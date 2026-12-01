import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  assertComputerHomeFence,
  beginComputerHomeWriterOperation,
  bindComputerHomeWriterContainer,
  readComputerHomeResourceState,
  readPendingComputerHomeWriter,
  recordComputerHomeStopReceipt,
  hasStoppedComputerHomeOperationReceipt,
  finishComputerHomeOperation,
  type ComputerHomeFence,
  type ComputerHomeWriterOperation,
  type HomeStopTrigger,
  type StoredHomeStopReceipt,
} from './home-store.js';
import { homeOutputAdmission } from './home-output-admission.js';
import {
  checkpointComputerHomeDocker,
  type DockerHomeConfig,
} from './home-docker.js';

const exec = promisify(execFile);

/** Server-owned launch configuration; never derive image, command or context
 * from a model/tool argument. */
export type HomeWriterConfig = DockerHomeConfig & {
  context: string;
  command: readonly string[];
};

export type HomeWriterStopReceipt = StoredHomeStopReceipt;

type WriterState =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'uncertain';

const activeWriters = new Map<string, HomeWriter>();
const inFlightStops = new Map<string, Promise<HomeWriterStopReceipt>>();

/** Experimental internal writer. Every mutation is covered by a persistent
 * operation marker. An ambiguous Docker outcome can never be checkpointed or
 * released by this instance. Stop does not require a still-valid Home fence. */
export class HomeWriter {
  readonly #name: string;
  readonly #marker: string;
  readonly #fence: ComputerHomeFence;
  readonly #config: HomeWriterConfig;
  readonly #volume: string;
  readonly #daemonId: string;
  readonly #operationId: string;
  #operation: string;
  readonly #admission;
  #state: WriterState = 'starting';
  #containerId?: string;
  #start: Promise<void>;
  #stop?: Promise<void>;
  #waitController?: AbortController;
  #timer: ReturnType<typeof setInterval>;
  #signal?: AbortSignal;
  #onAbort = () => {
    void this.stop().catch(() => {});
  };

  private constructor(
    fence: ComputerHomeFence,
    config: HomeWriterConfig,
    volume: string,
    daemonId: string,
    operation: string,
    name: string,
    marker: string,
    signal?: AbortSignal,
    options?: {
      authorize?: () => void;
      onAdmissionDenied?: () => void;
    },
  ) {
    this.#fence = fence;
    this.#name = name;
    this.#marker = marker;
    this.#config = { ...config, command: [...config.command] };
    this.#volume = volume;
    this.#daemonId = daemonId;
    this.#operation = operation;
    this.#operationId = (
      JSON.parse(operation) as ComputerHomeWriterOperation
    ).operation;
    this.#admission = homeOutputAdmission(
      fence,
      () => {
        void this.stop()
          .catch(() => {})
          .finally(() => {
            options?.onAdmissionDenied?.();
          });
      },
      options?.authorize,
    );
    this.#start = this.#launch();
    this.#timer = setInterval(() => {
      this.#admission.allows();
    }, 200);
    this.#timer.unref();
    this.#signal = signal;
    signal?.addEventListener('abort', this.#onAbort, { once: true });
    if (signal?.aborted) this.#onAbort();
  }

  static async start(
    fence: ComputerHomeFence,
    config: HomeWriterConfig,
    signal?: AbortSignal,
    options?: {
      authorize?: () => void;
      onAdmissionDenied?: () => void;
    },
  ): Promise<HomeWriter> {
    if (signal?.aborted) throw new Error('Home writer cancelled');
    if (
      !/^sha256:[a-f0-9]{64}$/.test(config.imageId) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(config.context) ||
      !Number.isSafeInteger(config.uid) ||
      config.uid < 1 ||
      config.uid > 2147483647 ||
      !Number.isSafeInteger(config.gid) ||
      config.gid < 1 ||
      config.gid > 2147483647 ||
      !config.command.length ||
      config.command.some(
        (x) => typeof x !== 'string' || !x || x.includes('\0'),
      )
    ) {
      throw new Error('Invalid Home writer configuration');
    }
    const current = assertComputerHomeFence(fence);
    if (
      !current.volumeId ||
      !/^opendot-home-[0-9a-f-]{36}$/.test(current.volumeId)
    )
      throw new Error('Home writer volume unavailable');
    const trusted = { ...config, command: [...config.command] };
    let daemonId: string;
    try {
      daemonId = (
        await exec(
          'docker',
          ['--context', trusted.context, 'info', '--format', '{{.ID}}'],
          { timeout: 30000, maxBuffer: 65536, encoding: 'utf8' },
        )
      ).stdout.trim();
    } catch {
      throw new Error('Home writer daemon unavailable');
    }
    const name = `opendot-home-writer-${randomUUID()}`;
    const marker = randomUUID();
    const operation = beginComputerHomeWriterOperation(fence, {
      name,
      marker,
      context: trusted.context,
      daemonId,
      volumeId: current.volumeId,
    });
    const writer = new HomeWriter(
      fence,
      trusted,
      current.volumeId,
      daemonId,
      operation,
      name,
      marker,
      signal,
      options,
    );
    activeWriters.set(fence.homeId, writer);
    try {
      await writer.#start;
      if (signal?.aborted) {
        await writer.stop();
        throw new Error('Home writer cancelled');
      }
      return writer;
    } catch {
      clearInterval(writer.#timer);
      signal?.removeEventListener('abort', writer.#onAbort);
      throw new Error('Home writer launch uncertain');
    }
  }

  get state(): WriterState {
    return this.#state;
  }

  get operationId(): string {
    return this.#operationId;
  }

  get containerId(): string | undefined {
    return this.#containerId;
  }

  get volumeId(): string {
    return this.#volume;
  }

  get daemonId(): string {
    return this.#daemonId;
  }

  matchesOperation(pendingOperation: string): boolean {
    return this.#operation === pendingOperation;
  }

  async #docker(args: string[]): Promise<string> {
    try {
      const result = await exec(
        'docker',
        ['--context', this.#config.context, ...args],
        {
          timeout: 30000,
          maxBuffer: 65536,
          encoding: 'utf8',
        },
      );
      return result.stdout.trim();
    } catch {
      throw new Error('Home writer Docker operation uncertain');
    }
  }

  async #launch(): Promise<void> {
    try {
      assertComputerHomeFence(this.#fence);
      const owner = await this.#docker([
        'volume',
        'inspect',
        '--format',
        '{{ index .Labels "opendot.home.id" }}',
        this.#volume,
      ]);
      if (owner !== this.#fence.homeId)
        throw new Error('Home volume ownership unavailable');
      assertComputerHomeFence(this.#fence);
      const containerId = await this.#docker([
        'create',
        '--name',
        this.#name,
        '--label',
        `opendot.home.writer=${this.#marker}`,
        '--label',
        `opendot.home.id=${this.#fence.homeId}`,
        '--network',
        'none',
        '--log-driver',
        'none',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--pids-limit',
        '64',
        '--memory',
        '128m',
        '--cpus',
        '0.5',
        '--pull',
        'never',
        '--user',
        `${this.#config.uid}:${this.#config.gid}`,
        '--mount',
        `type=volume,src=${this.#volume},dst=/workspace`,
        this.#config.imageId,
        ...this.#config.command,
      ]);
      this.#operation = bindComputerHomeWriterContainer(
        this.#fence,
        this.#operation,
        containerId,
      );
      this.#containerId = containerId;
      assertComputerHomeFence(this.#fence);
      await this.#docker(['start', containerId]);
      assertComputerHomeFence(this.#fence);
      this.#state = 'running';
    } catch (error) {
      this.#state = 'uncertain';
      // A create/start response may have been lost. A best-effort stop cannot
      // establish absence of a late operation, so the marker remains pending.
      if (!this.#containerId) {
        void this.#docker([
          'inspect',
          '--format',
          '{{.Id}} {{ index .Config.Labels "opendot.home.writer" }}',
          this.#name,
        ])
          .then((result) => {
            const [id, marker] = result.split(' ');
            return /^[a-f0-9]{64}$/.test(id) && marker === this.#marker
              ? this.#docker(['rm', '-f', id])
              : undefined;
          })
          .catch(() => {});
      }
      throw error;
    }
  }

  async wait(signal?: AbortSignal): Promise<number> {
    if (this.#state !== 'running' || !this.#containerId)
      throw new Error('Home writer is not running');
    if (signal?.aborted) {
      await this.stop().catch(() => {});
      throw new Error('Home writer cancelled');
    }
    const controller = new AbortController();
    this.#waitController = controller;
    const onSignalAbort = () => controller.abort();
    signal?.addEventListener('abort', onSignalAbort, { once: true });
    try {
      const result = await exec(
        'docker',
        ['--context', this.#config.context, 'wait', this.#containerId],
        {
          timeout: 60000,
          maxBuffer: 65536,
          encoding: 'utf8',
          signal: controller.signal,
        },
      );
      const code = Number.parseInt(result.stdout.trim(), 10);
      if (this.#state !== 'running')
        throw new Error('Home writer stopped before completion');
      assertComputerHomeFence(this.#fence);
      if (!Number.isSafeInteger(code) || code !== 0)
        throw new Error('Home writer execution failed');
      return 0;
    } catch (error) {
      if (signal?.aborted || controller.signal.aborted) {
        throw new Error('Home writer cancelled');
      }
      throw error instanceof Error &&
        error.message.startsWith('Home writer')
        ? error
        : new Error('Home writer execution failed');
    } finally {
      signal?.removeEventListener('abort', onSignalAbort);
      if (this.#waitController === controller) this.#waitController = undefined;
    }
  }

  stop(): Promise<void> {
    this.#stop ??= this.#stopOnce();
    return this.#stop;
  }

  async #stopOnce(): Promise<void> {
    try {
      this.#waitController?.abort();
      try {
        await this.#start;
      } catch (error) {
        // If create succeeded and containerId was bound before launch failed
        // (e.g. fence revoked during start), we can still inspect and remove it.
        if (!this.#containerId) throw error;
      }
      this.#state = 'stopping';
      if (!this.#containerId)
        throw new Error('Home writer identity unavailable');
      const marker = await this.#docker([
        'inspect',
        '--format',
        '{{ index .Config.Labels "opendot.home.writer" }}',
        this.#containerId,
      ]);
      if (marker !== this.#marker)
        throw new Error('Home writer identity unavailable');
      await this.#docker(['rm', '-f', this.#containerId]);
      const attached = await this.#docker([
        'ps',
        '--all',
        '--quiet',
        '--filter',
        `volume=${this.#volume}`,
      ]);
      if (attached) throw new Error('Home writer remains attached');
      this.#state = 'stopped';
    } catch (error) {
      this.#state = 'uncertain';
      throw error;
    } finally {
      clearInterval(this.#timer);
      this.#signal?.removeEventListener('abort', this.#onAbort);
    }
  }

  /** Checkpoint is available only after a successful stop, while authority
   * and the same fence remain valid. Revoked writers are never checkpointed. */
  async checkpoint(
    expectedRevision: number,
    requestId: string,
    options?: { signal?: AbortSignal },
  ) {
    await this.stop();
    if (options?.signal?.aborted) throw new Error('Home writer cancelled');
    assertComputerHomeFence(this.#fence);
    finishComputerHomeOperation(this.#fence, this.#operation);
    if (activeWriters.get(this.#fence.homeId) === this)
      activeWriters.delete(this.#fence.homeId);
    return checkpointComputerHomeDocker(
      this.#fence,
      expectedRevision,
      requestId,
      this.#config,
      options,
    );
  }
}

async function dockerInContext(context: string, args: string[]) {
  try {
    return (
      await exec('docker', ['--context', context, ...args], {
        timeout: 30000,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      })
    ).stdout.trim();
  } catch {
    throw new Error('Home writer stop uncertain');
  }
}

/** Independent stop-only reconciliation. Pending remains durable even when
 * removal succeeds: a late Docker request or daemon change is not disproved. */
export async function stopPendingComputerHomeWriter(
  homeId: string,
): Promise<void> {
  const target = readPendingComputerHomeWriter(homeId);
  if (!target?.containerId) throw new Error('Home writer target uncertain');
  if (
    (await dockerInContext(target.context, [
      'info',
      '--format',
      '{{.ID}}',
    ])) !== target.daemonId
  )
    throw new Error('Home writer daemon changed');
  let inspection: {
    Id: string;
    Name: string;
    Config: { Labels: Record<string, string> };
    Mounts: Array<{
      Type: string;
      Name: string;
      Destination: string;
      RW: boolean;
    }>;
  };
  try {
    inspection = JSON.parse(
      await dockerInContext(target.context, [
        'inspect',
        '--format',
        '{{json .}}',
        target.containerId,
      ]),
    );
  } catch {
    throw new Error('Home writer identity uncertain');
  }
  if (
    inspection.Id !== target.containerId ||
    inspection.Name !== `/${target.name}` ||
    inspection.Config?.Labels?.['opendot.home.writer'] !== target.marker ||
    inspection.Config?.Labels?.['opendot.home.id'] !== homeId ||
    !inspection.Mounts?.some(
      (m) =>
        m.Type === 'volume' &&
        m.Name === target.volumeId &&
        m.Destination === '/workspace' &&
        m.RW,
    )
  )
    throw new Error('Home writer identity mismatch');
  if (
    (await dockerInContext(target.context, [
      'info',
      '--format',
      '{{.ID}}',
    ])) !== target.daemonId
  )
    throw new Error('Home writer daemon changed');
  await dockerInContext(target.context, ['rm', '-f', target.containerId]);
  const attached = await dockerInContext(target.context, [
    'ps',
    '--all',
    '--quiet',
    '--filter',
    `volume=${target.volumeId}`,
  ]);
  if (attached) throw new Error('Home writer remains attached');
}

async function stopComputerHomeWriterOnce(
  homeId: string,
  trigger: HomeStopTrigger,
  options?: { sessionId?: string },
): Promise<HomeWriterStopReceipt> {
  const resourceState = readComputerHomeResourceState(homeId);
  const writer = activeWriters.get(homeId);
  if (
    writer &&
    (!resourceState?.pendingOperation ||
      writer.matchesOperation(resourceState.pendingOperation))
  ) {
    try {
      await writer.stop();
      if (writer.state !== 'stopped')
        throw new Error('Home writer stop uncertain');
      return recordComputerHomeStopReceipt({
        homeId,
        sessionId: options?.sessionId,
        trigger,
        state: 'stopped',
        operationId: writer.operationId,
        containerId: writer.containerId ?? null,
        volumeId: writer.volumeId,
        daemonId: writer.daemonId,
      });
    } catch (error) {
      return recordComputerHomeStopReceipt({
        homeId,
        sessionId: options?.sessionId,
        trigger,
        state: 'uncertain',
        operationId: writer.operationId,
        containerId: writer.containerId ?? null,
        volumeId: writer.volumeId,
        daemonId: writer.daemonId,
        reason:
          error instanceof Error ? error.message : 'Home writer stop uncertain',
      });
    }
  }
  if (!resourceState?.pendingOperation) {
    return recordComputerHomeStopReceipt({
      homeId,
      sessionId: options?.sessionId,
      trigger,
      state: 'stopped',
      volumeId: resourceState?.volumeId ?? null,
      reason: 'no_pending_writer',
    });
  }
  let parsedMeta: Partial<ComputerHomeWriterOperation> = {};
  try {
    parsedMeta = readPendingComputerHomeWriter(homeId) ?? {};
  } catch {
    // Preserve null metadata when pending_operation is non-writer or corrupt.
  }
  try {
    await stopPendingComputerHomeWriter(homeId);
    return recordComputerHomeStopReceipt({
      homeId,
      sessionId: options?.sessionId,
      trigger,
      state: 'stopped',
      operationId: parsedMeta.operation ?? null,
      containerId: parsedMeta.containerId ?? null,
      volumeId: parsedMeta.volumeId ?? resourceState.volumeId ?? null,
      daemonId: parsedMeta.daemonId ?? null,
    });
  } catch (error) {
    if (
      parsedMeta.operation &&
      parsedMeta.containerId &&
      parsedMeta.context &&
      parsedMeta.daemonId &&
      parsedMeta.volumeId &&
      hasStoppedComputerHomeOperationReceipt(
        homeId,
        parsedMeta.operation,
        parsedMeta.containerId,
      )
    ) {
      try {
        if (
          (await dockerInContext(parsedMeta.context, [
            'info',
            '--format',
            '{{.ID}}',
          ])) !== parsedMeta.daemonId
        )
          throw new Error('Home writer daemon changed');
        const attached = await dockerInContext(parsedMeta.context, [
          'ps',
          '--all',
          '--quiet',
          '--filter',
          `volume=${parsedMeta.volumeId}`,
        ]);
        if (attached) throw new Error('Home writer remains attached');
        return recordComputerHomeStopReceipt({
          homeId,
          sessionId: options?.sessionId,
          trigger,
          state: 'stopped',
          operationId: parsedMeta.operation,
          containerId: parsedMeta.containerId,
          volumeId: parsedMeta.volumeId,
          daemonId: parsedMeta.daemonId,
        });
      } catch (recheckError) {
        return recordComputerHomeStopReceipt({
          homeId,
          sessionId: options?.sessionId,
          trigger,
          state: 'uncertain',
          operationId: parsedMeta.operation,
          containerId: parsedMeta.containerId,
          volumeId: parsedMeta.volumeId,
          daemonId: parsedMeta.daemonId,
          reason:
            recheckError instanceof Error
              ? recheckError.message
              : 'Home writer stop uncertain',
        });
      }
    }
    return recordComputerHomeStopReceipt({
      homeId,
      sessionId: options?.sessionId,
      trigger,
      state: 'uncertain',
      operationId: parsedMeta.operation ?? null,
      containerId: parsedMeta.containerId ?? null,
      volumeId: parsedMeta.volumeId ?? resourceState.volumeId ?? null,
      daemonId: parsedMeta.daemonId ?? null,
      reason:
        error instanceof Error ? error.message : 'Home writer stop uncertain',
    });
  }
}

export async function stopPendingComputerHomeWriterWithReceipt(
  homeId: string,
  trigger: HomeStopTrigger,
  options?: { sessionId?: string },
): Promise<HomeWriterStopReceipt> {
  const existing = inFlightStops.get(homeId);
  if (existing) return existing;
  const work = stopComputerHomeWriterOnce(homeId, trigger, options).finally(
    () => {
      if (inFlightStops.get(homeId) === work) inFlightStops.delete(homeId);
    },
  );
  inFlightStops.set(homeId, work);
  return work;
}
