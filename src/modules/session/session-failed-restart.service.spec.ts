import { randomUUID } from 'node:crypto';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { DataSource, Repository } from 'typeorm';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { EngineStatus, type EngineEventCallbacks } from '../../engine/interfaces/whatsapp-engine.interface';
import {
  ACCOUNT_REJECTED_REASON,
  CONNECTION_REPLACED_REASON,
  STALE_PROFILE_ADVICE,
} from '../../engine/terminal-engine-failure';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionEngineLifecycle } from './session-engine-lifecycle.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionFailedRestart } from './session-failed-restart.service';
import { SessionModule } from './session.module';
import { SessionOwnershipService } from './session-ownership.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { SessionService } from './session.service';

const PHONE = '628111';
const MINUTE = 60_000;
/** What the whatsapp-web.js adapter reports for a restored login that misses the readiness deadline. */
const NEVER_READY = 'WhatsApp Web restored the saved session but never became ready; the saved credentials were kept.';

/** Yields to the event loop until `condition` holds, failing after a real-time deadline. */
async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = process.hrtime.bigint() + 2_000_000_000n;
  while (!(await condition())) {
    if (process.hrtime.bigint() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

/** A browser engine as the lifecycle sees one. What WhatsApp answers is up to the test. */
class StandInEngine {
  status = EngineStatus.INITIALIZING;
  callbacks: EngineEventCallbacks = {};
  readonly destroy = jest.fn().mockResolvedValue(undefined);
  readonly forceDestroy = jest.fn().mockResolvedValue(undefined);
  readonly disconnect = jest.fn().mockResolvedValue(undefined);
  readonly logout = jest.fn().mockResolvedValue(undefined);

  constructor(
    readonly sessionId: string,
    private readonly launch: () => Promise<void>,
  ) {}

  initialize(callbacks: EngineEventCallbacks): Promise<void> {
    this.callbacks = callbacks;
    return this.launch();
  }

  getStatus(): EngineStatus {
    return this.status;
  }

  getPhoneNumber(): string {
    return PHONE;
  }

  comesUp(): void {
    this.report(EngineStatus.READY);
    this.callbacks.onReady?.(PHONE, 'Bot');
  }

  fails(reason = NEVER_READY): void {
    this.report(EngineStatus.FAILED);
    this.callbacks.onError?.(reason);
  }

  private report(status: EngineStatus): void {
    this.status = status;
    this.callbacks.onStateChanged?.(status);
  }
}

describe('SessionFailedRestart', () => {
  let db: DataSource;
  let sessions: Repository<Session>;
  const servers: Array<{
    lifecycle: SessionEngineLifecycle;
    restarts: SessionFailedRestart;
    engines: StandInEngine[];
    purgeLogin: jest.Mock;
  }> = [];

  beforeAll(async () => {
    db = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [Session],
      synchronize: true,
    }).initialize();
    sessions = db.getRepository(Session);
  });

  afterAll(() => db.destroy());

  afterEach(async () => {
    const erasers = servers.flatMap(({ purgeLogin, engines }) => [purgeLogin, ...engines.map(engine => engine.logout)]);
    const lostLogins = erasers.filter(erase => erase.mock.calls.length > 0).length;
    jest.restoreAllMocks();
    jest.useRealTimers();
    for (const { lifecycle, restarts } of servers.splice(0)) {
      await lifecycle.shutdown();
      await restarts.onModuleDestroy();
    }
    await sessions.clear();
    // Whatever happened to the session, nothing erased its login or unlinked the phone.
    expect(lostLogins).toBe(0);
  });

  /**
   * One OpenWA process over the shared database, wired from the real session, lifecycle and ownership
   * services. Only the browser and the login folder are stand-ins.
   */
  function server(settings: Record<string, unknown> = {}) {
    const values: Record<string, unknown> = {
      'session.nodeId': 'this-server',
      'session.leaseTtlMs': 60_000,
      features: { autoStartSessions: true },
      ...settings,
    };
    const config = { get: (key: string, fallback?: unknown) => values[key] ?? fallback };
    const drain = { begun: false };
    const shutdown = { isShuttingDown: () => drain.begun };
    /** The logins saved on disk: session id to fingerprint. Every session has one unless a test removes it. */
    const login = { saved: true, fingerprint: null as string | null };
    /** A full disk: the login folder cannot be prepared, so a launch fails before there is any browser. */
    const disk = { full: false };
    const engines: StandInEngine[] = [];
    /** How the next launches go; a launch with nothing queued finishes at once. */
    const launches: Array<() => Promise<void>> = [];
    const factory = {
      create: jest.fn(({ sessionId }: { sessionId: string }) => {
        if (disk.full) throw new Error('ENOSPC: no space left on device, mkdir');
        const engine = new StandInEngine(sessionId, launches.shift() ?? (() => Promise.resolve()));
        engines.push(engine);
        return engine;
      }),
      purgeSessionData: jest.fn().mockResolvedValue(undefined),
      hasAuthCredentials: () => login.saved,
      credentialFingerprint: () => login.fingerprint,
    };
    const ownership = new SessionOwnershipService(sessions, config as never);
    const registry = new EngineRegistry();
    const errors = new SessionErrorStore();
    const restrictions = new SessionRestrictionStore();
    const presence = { clear: jest.fn(), getOwnIntent: jest.fn() };
    const events = {
      emitSessionStatus: jest.fn(),
      emitSessionDisconnected: jest.fn(),
      emitSessionAuthenticated: jest.fn(),
    };
    const watchdog = { clear: jest.fn(), start: jest.fn(), stop: jest.fn() };
    const hooks = { execute: jest.fn().mockResolvedValue({ continue: true }) };
    const lifecycle = new SessionEngineLifecycle(
      sessions,
      db,
      factory as never,
      registry,
      watchdog as never,
      {
        drainInboundCommits: jest.fn().mockResolvedValue(undefined),
        settleParkedChanges: jest.fn().mockResolvedValue(undefined),
      } as never,
      errors,
      restrictions,
      presence as never,
      events as never,
      { dispatch: jest.fn().mockResolvedValue(undefined) } as never,
      hooks as never,
      {} as never,
      config as never,
      shutdown as never,
      undefined,
      ownership,
    );
    const service = new SessionService(
      sessions,
      {} as never,
      db,
      registry,
      watchdog as never,
      errors,
      restrictions,
      presence as never,
      hooks as never,
      lifecycle,
      {} as never,
      config as never,
      ownership,
      shutdown as never,
    );
    const restarts = new SessionFailedRestart(
      sessions,
      service,
      lifecycle,
      registry,
      errors,
      ownership,
      config as never,
      shutdown as never,
    );
    servers.push({ lifecycle, restarts, engines, purgeLogin: factory.purgeSessionData });
    return { service, lifecycle, restarts, engines, launches, login, disk, drain };
  }

  /** A session linked to a phone, as its row looks on a server that is not running it. */
  async function linked(row: Partial<Session> = {}): Promise<string> {
    const saved = await sessions.save(
      sessions.create({
        name: `bot-${randomUUID().slice(0, 8)}`,
        status: SessionStatus.DISCONNECTED,
        phone: PHONE,
        config: {},
        ...row,
      }),
    );
    return saved.id;
  }

  const status = async (id: string): Promise<SessionStatus> => (await sessions.findOneByOrFail({ id })).status;

  /** Waits for what an engine reported to reach the row and for the lifecycle to let go of the engine. */
  async function settlesAs(expected: SessionStatus, id: string, lifecycle: SessionEngineLifecycle): Promise<void> {
    await until(
      async () =>
        (await status(id)) === expected && (expected === SessionStatus.READY || !lifecycle.isEngineActive(id)),
      `the session to be ${expected}`,
    );
  }

  /** A server on which the session has just failed with its login still saved, and a clock for its sweeps. */
  async function failedSession(settings?: Record<string, unknown>, reason?: string) {
    const id = await linked();
    const node = server(settings);
    await node.service.start(id);
    node.engines[0].fails(reason);
    await settlesAs(SessionStatus.FAILED, id, node.lifecycle);
    const clock = { now: Date.now() };

    /** Sweeps once a minute, starting now, and answers how many minutes pass until the session is launched. */
    const minutesToNextLaunch = async (): Promise<number> => {
      const before = node.engines.length;
      for (let minutes = 0; minutes <= 90; minutes++) {
        await node.restarts.sweep(clock.now);
        if (node.engines.length > before) return minutes;
        clock.now += MINUTE;
      }
      return Infinity;
    };
    const failsAgain = async (): Promise<void> => {
      node.engines.at(-1)!.fails();
      await settlesAs(SessionStatus.FAILED, id, node.lifecycle);
    };
    const staysReady = async (minutes: number): Promise<void> => {
      node.engines.at(-1)!.comesUp();
      await settlesAs(SessionStatus.READY, id, node.lifecycle);
      await node.restarts.sweep(clock.now);
      for (let i = 0; i < minutes; i++) {
        clock.now += MINUTE;
        await node.restarts.sweep(clock.now);
      }
    };
    return { ...node, id, clock, minutesToNextLaunch, failsAgain, staysReady };
  }

  /** Every sweep of an hour and a half, long past any wait. */
  async function sweepForLong(restarts: SessionFailedRestart): Promise<void> {
    const from = Date.now();
    for (let minutes = 0; minutes <= 90; minutes++) await restarts.sweep(from + minutes * MINUTE);
  }

  it('is part of the running app', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, SessionModule)).toContain(SessionFailedRestart);
  });

  describe('bringing a session back', () => {
    it('restarts a failed session after a minute, and it is ready again', async () => {
      const { restarts, engines, id, lifecycle, clock } = await failedSession();

      await restarts.sweep(clock.now);
      await restarts.sweep(clock.now + 59_000);
      expect(engines).toHaveLength(1);

      await restarts.sweep(clock.now + 60_000);
      expect(engines.map(engine => engine.sessionId)).toEqual([id, id]);
      engines[1].comesUp();
      await settlesAs(SessionStatus.READY, id, lifecycle);
    });

    it('waits longer after every restart that does not help, up to half an hour', async () => {
      const { minutesToNextLaunch, failsAgain } = await failedSession();

      const waits: number[] = [];
      for (let i = 0; i < 8; i++) {
        waits.push(await minutesToNextLaunch());
        await failsAgain();
      }

      expect(waits).toEqual([1, 2, 4, 8, 16, 30, 30, 30]);
    });

    it('goes back to the short wait once the session has stayed ready for five minutes', async () => {
      const { minutesToNextLaunch, failsAgain, staysReady } = await failedSession();
      await minutesToNextLaunch();
      await failsAgain();
      await minutesToNextLaunch();

      await staysReady(5);
      await failsAgain();

      expect(await minutesToNextLaunch()).toBe(1);
    });

    it('keeps the longer wait when the session fails again before that', async () => {
      const { minutesToNextLaunch, failsAgain, staysReady } = await failedSession();
      await minutesToNextLaunch();
      await failsAgain();
      await minutesToNextLaunch();

      await staysReady(4);
      await failsAgain();

      expect(await minutesToNextLaunch()).toBe(4);
    });

    it('goes back to the short wait after somebody stops the session and starts it by hand', async () => {
      const { service, restarts, id, clock, minutesToNextLaunch, failsAgain } = await failedSession();
      await minutesToNextLaunch();
      await failsAgain();
      await minutesToNextLaunch();

      await service.stop(id);
      await restarts.sweep(clock.now);
      await service.start(id, { explicit: true });
      await failsAgain();

      expect(await minutesToNextLaunch()).toBe(1);
    });

    it('restarts a session whose start timed out, which is left disconnected', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'hrtime'] });
      const id = await linked();
      const { service, restarts, engines, launches } = server();
      launches.push(() => new Promise(() => undefined));
      const start = expect(service.start(id)).rejects.toThrow('initialization timed out');
      await jest.advanceTimersByTimeAsync(60_000);
      await start;
      expect(await status(id)).toBe(SessionStatus.DISCONNECTED);

      const now = Date.now();
      await restarts.sweep(now);
      await restarts.sweep(now + MINUTE);

      expect(engines).toHaveLength(2);
    });

    it('keeps trying a timed-out session when a restart fails before there is a browser', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'hrtime'] });
      const id = await linked();
      const { service, restarts, engines, launches, disk } = server();
      launches.push(() => new Promise(() => undefined));
      const start = expect(service.start(id)).rejects.toThrow('initialization timed out');
      await jest.advanceTimersByTimeAsync(60_000);
      await start;
      const now = Date.now();
      await restarts.sweep(now);
      disk.full = true;
      await restarts.sweep(now + MINUTE);
      expect(await status(id)).toBe(SessionStatus.DISCONNECTED);
      expect(engines).toHaveLength(1);

      disk.full = false;
      await restarts.sweep(now + MINUTE);
      await restarts.sweep(now + 3 * MINUTE);

      expect(engines).toHaveLength(2);
    });

    it('keeps trying when a restart gives the session up, as after the database was stuck meanwhile', async () => {
      const id = await linked({ status: SessionStatus.FAILED });
      const { restarts, engines, launches } = server();
      // The claim on the session could not be renewed while its browser started.
      launches.push(async () => {
        await sessions.update(id, { leaseExpiresAt: new Date(Date.now() - 1_000) });
      });
      const now = Date.now();
      await restarts.sweep(now);
      await restarts.sweep(now + MINUTE);
      expect(await status(id)).toBe(SessionStatus.DISCONNECTED);

      await restarts.sweep(now + MINUTE);
      await restarts.sweep(now + 3 * MINUTE);

      expect(engines).toHaveLength(2);
    });

    it('restarts a session that was already failed when the server started', async () => {
      const id = await linked({ status: SessionStatus.FAILED });
      const { restarts, engines } = server();

      const now = Date.now();
      await restarts.sweep(now);
      await restarts.sweep(now + MINUTE);

      expect(engines.map(engine => engine.sessionId)).toEqual([id]);
    });

    it('restarts a session whose page was reloaded while it started', async () => {
      const { minutesToNextLaunch } = await failedSession(
        {},
        `Execution context was destroyed. ${STALE_PROFILE_ADVICE}`,
      );

      expect(await minutesToNextLaunch()).toBe(1);
    });

    it('still brings back the other sessions when one cannot start', async () => {
      const first = await linked({ status: SessionStatus.FAILED });
      const second = await linked({ status: SessionStatus.FAILED });
      const { restarts, engines, launches } = server();
      launches.push(() => Promise.reject(new Error('Chromium failed to launch')));

      const now = Date.now();
      await restarts.sweep(now);
      await restarts.sweep(now + MINUTE);
      await restarts.sweep(now + MINUTE + 30_000);

      expect(engines.map(engine => engine.sessionId).sort()).toEqual([first, second].sort());
    });

    it('launches one session per look, first the one that has waited longest', async () => {
      const later = await linked({ status: SessionStatus.READY });
      const sooner = await linked({ status: SessionStatus.FAILED });
      const { restarts, engines } = server();
      const now = Date.now();
      await restarts.sweep(now);
      await sessions.update(later, { status: SessionStatus.FAILED });
      await restarts.sweep(now + 30_000);

      await restarts.sweep(now + 2 * MINUTE);
      expect(engines.map(engine => engine.sessionId)).toEqual([sooner]);

      await restarts.sweep(now + 2 * MINUTE + 30_000);
      expect(engines.map(engine => engine.sessionId)).toEqual([sooner, later]);
    });

    it('waits for its turn while another session is starting, as during the boot auto-start', async () => {
      const other = await linked();
      const id = await linked({ status: SessionStatus.FAILED });
      const { service, restarts, engines, launches } = server();
      let finish: () => void = () => undefined;
      launches.push(() => new Promise(resolve => (finish = resolve)));
      const starting = service.start(other);
      await until(() => engines.length === 1, 'the other launch');
      const now = Date.now();
      await restarts.sweep(now);
      await restarts.sweep(now + MINUTE);
      expect(engines.map(engine => engine.sessionId)).toEqual([other]);

      finish();
      await starting;
      await restarts.sweep(now + MINUTE);

      expect(engines.map(engine => engine.sessionId)).toEqual([other, id]);
    });

    it('waits for a free slot when MAX_CONCURRENT_SESSIONS is reached, and takes it at once', async () => {
      const running = await linked();
      const id = await linked({ status: SessionStatus.FAILED });
      const { service, restarts, engines } = server({ 'sessions.maxConcurrent': 1 });
      await service.start(running);

      const now = Date.now();
      await restarts.sweep(now);
      await restarts.sweep(now + MINUTE);
      expect(engines.map(engine => engine.sessionId)).toEqual([running]);

      await service.stop(running);
      await restarts.sweep(now + 2 * MINUTE);
      expect(engines.map(engine => engine.sessionId)).toEqual([running, id]);
    });
  });

  describe('leaving a session alone', () => {
    it.each<[string, Partial<Session>]>([
      ['was never linked', { phone: null }],
      ['somebody stopped', { desiredState: 'stopped' }],
      ['is being deleted', { desiredState: 'deleting' }],
      ['turned its reconnects off', { config: { maxReconnectAttempts: 0 } }],
      ['has a reconnect limit of its own', { config: { maxReconnectAttempts: 5 } }],
      ['is only disconnected, as after restoring a backup', { status: SessionStatus.DISCONNECTED }],
      ['is waiting for its QR to be scanned', { status: SessionStatus.QR_READY }],
      ['needs somebody to act on the phone', { status: SessionStatus.ACTION_REQUIRED }],
      ['another server is running', { nodeId: 'other-server', leaseExpiresAt: new Date(Date.now() + 1e9) }],
    ])('never restarts a session that %s', async (_label, row) => {
      await linked({ status: SessionStatus.FAILED, ...row });
      const { restarts, service } = server();
      const start = jest.spyOn(service, 'start');

      await sweepForLong(restarts);

      expect(start).not.toHaveBeenCalled();
    });

    it('never restarts a session whose login is not saved here, which would only show a QR', async () => {
      await linked({ status: SessionStatus.FAILED });
      const { restarts, service, login } = server();
      const start = jest.spyOn(service, 'start');
      login.saved = false;

      await sweepForLong(restarts);

      expect(start).not.toHaveBeenCalled();
    });

    it('never restarts a session whose saved login is older than its last pairing', async () => {
      const pairedAt = new Date();
      await linked({
        status: SessionStatus.FAILED,
        pairedCredential: 'newer-login',
        pairedCredentialAt: pairedAt,
        connectedAt: pairedAt,
      });
      const { restarts, service, login } = server();
      const start = jest.spyOn(service, 'start');
      login.fingerprint = 'older-login';

      await sweepForLong(restarts);

      expect(start).not.toHaveBeenCalled();
    });

    it.each([ACCOUNT_REJECTED_REASON, CONNECTION_REPLACED_REASON])(
      'never restarts a session WhatsApp turned away: %s',
      async reason => {
        const { minutesToNextLaunch } = await failedSession({}, reason);

        expect(await minutesToNextLaunch()).toBe(Infinity);
      },
    );

    it('does not interfere with a session that is already reconnecting', async () => {
      const id = await linked();
      const { service, restarts, engines, lifecycle } = server();
      await service.start(id);
      engines[0].comesUp();
      await settlesAs(SessionStatus.READY, id, lifecycle);
      engines[0].callbacks.onActionRequired?.('Accept the new terms on the phone');
      engines[0].callbacks.onDisconnected?.('Page crashed');
      await until(async () => (await status(id)) === SessionStatus.DISCONNECTED, 'the drop to be stored');
      const start = jest.spyOn(service, 'start');

      await sweepForLong(restarts);

      expect(start).not.toHaveBeenCalled();
    });

    it('lets a Stop win that lands between its look and the launch', async () => {
      const { service, restarts, engines, id, clock } = await failedSession();
      await restarts.sweep(clock.now);
      const find = sessions.find.bind(sessions);
      jest.spyOn(sessions, 'find').mockImplementationOnce(async options => {
        const rows = await find(options);
        await service.stop(id);
        return rows;
      });

      await restarts.sweep(clock.now + MINUTE);

      expect(engines).toHaveLength(1);
      expect(await sessions.findOneByOrFail({ id })).toMatchObject({ desiredState: 'stopped' });
    });

    it('never launches a session that was unlinked while another one was starting', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'hrtime'] });
      const ids = [await linked({ status: SessionStatus.FAILED }), await linked({ status: SessionStatus.FAILED })];
      const { restarts, engines, launches } = server();
      let finish: () => void = () => undefined;
      launches.push(() => new Promise(resolve => (finish = resolve)));
      const now = Date.now();
      await restarts.sweep(now);
      const slow = restarts.sweep(now + MINUTE);
      await until(() => engines.length === 1, 'the first launch');

      await sessions.update(
        ids.find(id => id !== engines[0].sessionId)!,
        { phone: null },
      );
      finish();
      await jest.advanceTimersByTimeAsync(10_000);
      await slow;
      await restarts.sweep(now + 2 * MINUTE);

      expect(engines).toHaveLength(1);
    });

    it('stops once somebody presses Stop on the session', async () => {
      const { service, restarts, engines, id, clock } = await failedSession();
      await restarts.sweep(clock.now);

      await service.stop(id);
      await sweepForLong(restarts);

      expect(engines).toHaveLength(1);
    });
  });

  describe('what it tells the operator', () => {
    const warnings = (restarts: SessionFailedRestart): jest.SpyInstance =>
      jest.spyOn((restarts as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn');
    const actions = (spy: jest.SpyInstance): unknown[] =>
      spy.mock.calls.map(([, details]) => (details as { action?: string }).action);

    it('names the session, the reason, the wait and how to prevent it when it plans a restart', async () => {
      const { restarts, id, clock } = await failedSession();
      const warn = warnings(restarts);

      await restarts.sweep(clock.now);

      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`60s.*POST /api/sessions/${id}/stop`)),
        expect.objectContaining({ sessionId: id, reason: NEVER_READY, action: 'failed_restart_scheduled' }),
      );
    });

    it('says once, not on every look, that a failed session needs a person', async () => {
      await linked({ status: SessionStatus.FAILED });
      const { restarts, login } = server();
      login.saved = false;
      const warn = warnings(restarts);

      await sweepForLong(restarts);

      expect(actions(warn)).toEqual(['failed_restart_skipped']);
    });

    it('says once that a restart is waiting for a free slot', async () => {
      const running = await linked();
      await linked({ status: SessionStatus.FAILED });
      const { service, restarts } = server({ 'sessions.maxConcurrent': 1 });
      await service.start(running);
      const warn = warnings(restarts);

      await sweepForLong(restarts);

      expect(actions(warn)).toEqual(['failed_restart_scheduled', 'failed_restart_waiting']);
    });
  });

  describe('its timer', () => {
    beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'hrtime'] }));

    it('looks by itself once the app is up, and has the session back within two minutes', async () => {
      await linked({ status: SessionStatus.FAILED });
      const { restarts, engines } = server();

      restarts.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(2 * MINUTE);

      expect(engines).toHaveLength(1);
    });

    it('does nothing when AUTO_START_SESSIONS is off', async () => {
      await linked({ status: SessionStatus.FAILED });
      const { restarts, engines } = server({ features: { autoStartSessions: false } });

      restarts.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(90 * MINUTE);

      expect(engines).toEqual([]);
    });

    it('is not delayed when the clock of the server is set back', async () => {
      await linked({ status: SessionStatus.FAILED });
      const { restarts, engines } = server();

      restarts.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(MINUTE);
      jest.setSystemTime(Date.now() - 24 * 60 * MINUTE);
      await jest.advanceTimersByTimeAsync(MINUTE);

      expect(engines).toHaveLength(1);
    });

    it('keeps looking after the database fails once', async () => {
      await linked({ status: SessionStatus.FAILED });
      const { restarts, engines } = server();
      jest.spyOn(sessions, 'find').mockRejectedValueOnce(new Error('database is locked'));

      restarts.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(3 * MINUTE);

      expect(engines).toHaveLength(1);
    });

    it('launches nothing else while a restart is still starting', async () => {
      await linked({ status: SessionStatus.FAILED });
      await linked({ status: SessionStatus.FAILED });
      const { restarts, engines, launches } = server();
      let finish: () => void = () => undefined;
      launches.push(() => new Promise(resolve => (finish = resolve)));

      const now = Date.now();
      await restarts.sweep(now);
      const slow = restarts.sweep(now + MINUTE);
      await until(() => engines.length === 1, 'the first launch');
      await restarts.sweep(now + 2 * MINUTE);
      expect(engines).toHaveLength(1);

      finish();
      await slow;
      await restarts.sweep(now + 2 * MINUTE);
      expect(engines).toHaveLength(2);
    });

    it('launches nothing once the server is shutting down', async () => {
      await linked({ status: SessionStatus.FAILED });
      const { restarts, service, drain } = server();
      const start = jest.spyOn(service, 'start');
      const now = Date.now();
      await restarts.sweep(now);

      drain.begun = true;
      await restarts.sweep(now + MINUTE);

      expect(start).not.toHaveBeenCalled();
    });

    it('stops looking when the app closes, after the restart in flight has ended', async () => {
      const id = await linked({ status: SessionStatus.FAILED });
      const { restarts, engines, launches } = server();
      let fail: (error: Error) => void = () => undefined;
      launches.push(() => new Promise((_, reject) => (fail = reject)));
      restarts.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(2 * MINUTE);
      expect(engines).toHaveLength(1);

      let closed = false;
      const closing = restarts.onModuleDestroy().then(() => (closed = true));
      await jest.advanceTimersByTimeAsync(1_000);
      expect(closed).toBe(false);

      fail(new Error('Target closed'));
      await closing;
      expect(await status(id)).toBe(SessionStatus.FAILED);
      await jest.advanceTimersByTimeAsync(90 * MINUTE);
      expect(engines).toHaveLength(1);
    });

    it('does not hold the shutdown up for a browser that never answers', async () => {
      await linked({ status: SessionStatus.FAILED });
      const { restarts, launches, engines } = server();
      let answer: () => void = () => undefined;
      launches.push(() => new Promise(resolve => (answer = resolve)));
      restarts.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(2 * MINUTE);
      expect(engines).toHaveLength(1);

      let closed = false;
      const closing = restarts.onModuleDestroy().then(() => (closed = true));
      await jest.advanceTimersByTimeAsync(5_000);

      expect(closed).toBe(true);
      await closing;
      answer();
    });
  });
});
