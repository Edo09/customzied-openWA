import { Injectable, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { createLogger } from '../../common/services/logger.service';
import { ShutdownService } from '../../common/services/shutdown.service';
import { resolveFeatureFlags } from '../../config/feature-flags';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus } from '../../engine/interfaces/whatsapp-engine.interface';
import { isKnownTerminalEngineFailure, STALE_PROFILE_ADVICE } from '../../engine/terminal-engine-failure';
import { Session, SessionStatus } from './entities/session.entity';
import { STABLE_READY_MS } from './reconnect-policy';
import {
  resolveMaxConcurrentSessions,
  resolveReconnectConfig,
  SessionEngineLifecycle,
} from './session-engine-lifecycle.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionOwnershipService } from './session-ownership.service';
import { SessionService } from './session.service';

/** How often this looks for sessions that are down. Each look launches one at most. */
const SWEEP_MS = 30_000;
/** The wait before the first restart. It doubles after each one that does not bring the session back. */
const FIRST_WAIT_MS = 60_000;
const LONGEST_WAIT_MS = 30 * 60_000;
/**
 * How long shutdown waits for a restart in flight. SessionService tears the engines down at the same time (Nest runs
 * the destroy hooks of one module together), which normally ends it at once, so this adds nothing to the shutdown.
 */
const SHUTDOWN_WAIT_MS = 5_000;

interface SeenDown {
  /** Restarts since the session last stayed ready. */
  restarts: number;
  /** When the next restart is due. Unset until a sweep plans one. */
  dueAt?: number;
  /** The first sweep that found it ready again, while it stays ready. */
  readySince?: number;
  /** Why it is left to a person, once that has been logged. */
  leftBecause?: string;
}

/**
 * Restarts the sessions that went down for good while their WhatsApp login is still saved here.
 *
 * Nothing else does: a dropped session reconnects on its own, but one that ends FAILED waits for somebody to press
 * Start, across server restarts too, because the boot reset, auto-start and the takeover sweep all skip it. So does
 * one whose start timed out, which is left DISCONNECTED, until the next boot. The login is fine in both cases, so a
 * bot stays silent for hours over something a second launch gets past.
 *
 * It presses Start and nothing more: the restart goes through the ordinary start path, without `explicit`, so a stop
 * always wins and a session with no saved login is never opened just to show a QR. A session only a person can bring
 * back is left alone and named once in the log. It follows AUTO_START_SESSIONS, like the other starts nobody asked for.
 *
 * Fork addition, not in upstream OpenWA: kept in its own file, wired only in session.module.ts.
 */
@Injectable()
export class SessionFailedRestart implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = createLogger('SessionFailedRestart');
  private readonly seen = new Map<string, SeenDown>();
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  private waitingForSlot = false;
  private destroyed = false;

  constructor(
    @InjectRepository(Session, 'data')
    private readonly sessions: Repository<Session>,
    private readonly sessionService: SessionService,
    private readonly lifecycle: SessionEngineLifecycle,
    private readonly engines: EngineRegistry,
    private readonly sessionErrors: SessionErrorStore,
    private readonly ownership: SessionOwnershipService,
    @Optional()
    private readonly configService?: ConfigService,
    @Optional()
    private readonly shutdownService?: ShutdownService,
  ) {}

  onApplicationBootstrap(): void {
    if (!resolveFeatureFlags(this.configService).autoStartSessions) return;
    this.timer = setInterval(() => {
      this.sweep().catch((error: unknown) =>
        this.logger.warn('Could not look for failed sessions; trying again on the next pass', {
          action: 'failed_restart_sweep_error',
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }, SWEEP_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    clearInterval(this.timer);
    if (!this.running) return;
    let bound: NodeJS.Timeout | undefined;
    await Promise.race([
      this.running.catch(() => undefined),
      new Promise<void>(resolve => (bound = setTimeout(resolve, SHUTDOWN_WAIT_MS))),
    ]);
    clearTimeout(bound);
  }

  private get stopping(): boolean {
    return this.destroyed || this.shutdownService?.isShuttingDown() === true;
  }

  /**
   * One look. The timer drives it; `now` is for the spec, and by default a clock that a correction of the server's time
   * does not move. A look that is still launching a session is never doubled.
   */
  async sweep(now: number = performance.now()): Promise<void> {
    if (this.running || this.stopping) return;
    this.running = this.runSweep(now);
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  private async runSweep(now: number): Promise<void> {
    const rows = await this.sessions.find({
      where: this.ownership.claimableWhere().map(claimable => ({
        ...claimable,
        phone: Not(IsNull()),
        status: In([SessionStatus.FAILED, SessionStatus.DISCONNECTED]),
        desiredState: IsNull(),
      })),
    });
    const down = rows.filter(row => this.isDown(row));
    this.followRecovered(new Set(down.map(row => row.id)), now);
    const [next] = down
      .map(row => ({ row, dueAt: this.plan(row, now) ?? Infinity }))
      .filter(({ dueAt }) => dueAt <= now)
      .sort((a, b) => a.dueAt - b.dueAt);

    // One launch per look, so it always acts on a row just read. A launch already under way, by the boot auto-start or
    // by hand, goes first. What is not launched now stays due.
    if (!next || this.stopping || this.engines.initializing.size > 0 || !this.hasSlotFor(next.row)) return;
    await this.restart(next.row);
  }

  /**
   * Failed, or left disconnected by a launch: one that timed out has a recorded failure, and a restart that gave the
   * session up (its claim lapsed while the database was stuck) has none. Any other disconnected session waits for its
   * turn in the boot auto-start, or came from a restored backup.
   */
  private isDown(row: Session): boolean {
    if (this.lifecycle.isEngineActive(row.id)) return false;
    return (
      row.status === SessionStatus.FAILED ||
      this.sessionErrors.get(row.id) !== undefined ||
      (this.seen.get(row.id)?.restarts ?? 0) > 0
    );
  }

  /**
   * Keep the restart count of a session that is up again until it has stayed ready as long as a reconnect must for its
   * own count to start over, so one that comes up only to fail again keeps the longer waits.
   */
  private followRecovered(down: Set<string>, now: number): void {
    for (const [id, seen] of this.seen) {
      if (down.has(id)) {
        seen.readySince = undefined;
        continue;
      }
      seen.dueAt = undefined;
      seen.leftBecause = undefined;
      if (this.engines.get(id)?.getStatus() !== EngineStatus.READY) {
        seen.readySince = undefined;
        // Nothing runs it and it is not down: somebody stopped, unlinked or deleted it.
        if (!this.lifecycle.isEngineActive(id)) this.seen.delete(id);
        continue;
      }
      seen.readySince ??= now;
      if (now - seen.readySince >= STABLE_READY_MS) this.seen.delete(id);
    }
  }

  private entry(id: string): SeenDown {
    let seen = this.seen.get(id);
    if (!seen) this.seen.set(id, (seen = { restarts: 0 }));
    return seen;
  }

  /** When a session that is down is to be restarted, planned the first time it is asked. Undefined: not by itself. */
  private plan(row: Session, now: number): number | undefined {
    const seen = this.entry(row.id);
    const reason = this.sessionErrors.get(row.id);

    const leftBecause = this.needsPerson(row, reason);
    if (leftBecause) {
      if (seen.leftBecause !== leftBecause) {
        this.logger.warn(`Session ${row.name} is down and is not restarted automatically: ${leftBecause}`, {
          sessionId: row.id,
          reason,
          action: 'failed_restart_skipped',
        });
      }
      seen.leftBecause = leftBecause;
      seen.dueAt = undefined;
      return undefined;
    }
    seen.leftBecause = undefined;

    if (seen.dueAt === undefined) {
      const wait = Math.min(FIRST_WAIT_MS * 2 ** seen.restarts, LONGEST_WAIT_MS);
      seen.dueAt = now + wait;
      this.logger.warn(
        `Session ${row.name} is down with its login still saved; restarting it in ${wait / 1000}s ` +
          `(to keep it down: POST /api/sessions/${row.id}/stop)`,
        { sessionId: row.id, reason, restartsSoFar: seen.restarts, action: 'failed_restart_scheduled' },
      );
    }
    return seen.dueAt;
  }

  /** Why only a person can bring the session back, or undefined when another launch may. */
  private needsPerson(row: Session, reason: string | undefined): string | undefined {
    if (Number.isFinite(resolveReconnectConfig(row.config).maxAttempts)) {
      return 'it has a reconnect limit of its own (maxReconnectAttempts)';
    }
    const login = this.sessionService.credentialState(row.id, row);
    if (login === 'absent') return 'its WhatsApp login is not saved on this server, so it would only show a QR';
    if (login === 'superseded') return 'the login saved on this server is not the one from its last recorded pairing';
    // The stale-profile advice is not a refusal: a page reload during the launch carries it too, and the next launch
    // gets past that.
    if (reason && isKnownTerminalEngineFailure(reason) && !reason.includes(STALE_PROFILE_ADVICE)) {
      return 'WhatsApp refused the session';
    }
    return undefined;
  }

  /** Whether MAX_CONCURRENT_SESSIONS leaves room for one more. Says once that a restart waits for it. */
  private hasSlotFor(row: Session): boolean {
    const max = resolveMaxConcurrentSessions(this.configService);
    const free = max === null || this.sessionService.hasStartCapacity(max);
    if (!free && !this.waitingForSlot) {
      this.logger.warn(`Session ${row.name} waits for a free slot (MAX_CONCURRENT_SESSIONS=${max}) to be restarted`, {
        sessionId: row.id,
        action: 'failed_restart_waiting',
      });
    }
    this.waitingForSlot = !free;
    return free;
  }

  private async restart(row: Session): Promise<void> {
    const seen = this.entry(row.id);
    seen.restarts += 1;
    seen.dueAt = undefined;
    this.logger.log(`Restarting session ${row.name}`, {
      sessionId: row.id,
      restart: seen.restarts,
      action: 'failed_restart',
    });
    try {
      await this.sessionService.start(row.id);
    } catch (error) {
      // The start path has stored the outcome on the row; the next pass plans the next restart from it.
      if (this.stopping) return;
      this.logger.warn(`Session ${row.name} could not be restarted`, {
        sessionId: row.id,
        error: error instanceof Error ? error.message : String(error),
        action: 'failed_restart_error',
      });
    }
  }
}
