import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { decodeHomeArchive, encodeHomeArchive } from './home-archive.js';
import {
  assertComputerHomeFence,
  beginComputerHomeOperation,
  finishComputerHomeOperation,
  checkpointFencedComputerHomeArchive,
  getComputerHomeRevision,
  publishComputerHomeVolume,
  releaseComputerHomeFence,
  readComputerHomeArchive,
  recoverComputerHomeFenceAfterStop,
  type ComputerHomeFence,
  type HomeFile,
} from './home-store.js';

/** Trusted server configuration, never model or request input. The digest must
 * identify an already-local helper image with the verified numeric ownership. */
export type DockerHomeConfig = {
  imageId: string;
  uid: number;
  gid: number;
  context?: string;
};
function docker(config: DockerHomeConfig, args: string[], input?: Buffer) {
  if (
    !/^sha256:[a-f0-9]{64}$/.test(config.imageId) ||
    !Number.isSafeInteger(config.uid) ||
    config.uid < 1 ||
    config.uid > 2147483647 ||
    !Number.isSafeInteger(config.gid) ||
    config.gid < 1 ||
    config.gid > 2147483647 ||
    (config.context !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(config.context))
  )
    throw new Error('Invalid Docker Home configuration');
  try {
    return execFileSync(
      'docker',
      [...(config.context ? ['--context', config.context] : []), ...args],
      {
        input,
        encoding: 'buffer',
        timeout: 30000,
        maxBuffer: 512 * 1024 + 1,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
  } catch {
    // Docker errors may contain partial archive bytes in stdout/stderr.
    throw new Error('Docker Home operation failed');
  }
}
function volumeOwned(
  config: DockerHomeConfig,
  volume: string,
  marker: string,
): boolean {
  const labels = docker(config, [
    'volume',
    'inspect',
    '--format',
    '{{ index .Labels "opendot.home.stage" }}',
    volume,
  ])
    .toString()
    .trim();
  return labels === marker;
}
function assertVolumeStopped(config: DockerHomeConfig, volume: string | null) {
  if (
    volume &&
    docker(config, ['ps', '--all', '--quiet', '--filter', `volume=${volume}`])
      .toString()
      .trim()
  )
    throw new Error('Docker Home container still attached');
}
function normalize(files: ReturnType<typeof decodeHomeArchive>) {
  return files
    .map(({ path, data }) => ({ path, data: data.toString('base64') }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Restore into a newly created volume. No existing volume is overwritten or
 * deleted. Publication happens only after readback and a live ACL/fence check.
 * Caller must retain its exclusive fence through resource stop and must not
 * allow other Docker paths to mount this volume outside that fence. */
export function restoreComputerHomeDocker(
  fence: ComputerHomeFence,
  revision: number,
  config: DockerHomeConfig,
  options?: { stage?: readonly HomeFile[]; signal?: AbortSignal },
) {
  if (options?.signal?.aborted)
    throw new Error('Docker Home restore cancelled');
  const original = assertComputerHomeFence(fence);
  assertVolumeStopped(config, original.volumeId);
  const checkpoint =
    revision === 0
      ? (() => {
          if (
            getComputerHomeRevision(
              fence.sessionId,
              fence.ownerId,
              fence.homeId,
            ) !== 0
          )
            throw new Error('Computer Home revision unavailable');
          return {
            revision: 0,
            digest: '',
            archive: encodeHomeArchive([], 'home', {
              uid: config.uid,
              gid: config.gid,
            }),
          };
        })()
      : readComputerHomeArchive(
          fence.sessionId,
          fence.ownerId,
          fence.homeId,
          revision,
          { uid: config.uid, gid: config.gid },
        );
  const verified = decodeHomeArchive(checkpoint.archive, 'home');
  const stageArchive = options?.stage
    ? encodeHomeArchive(options.stage, 'stage', {
        uid: config.uid,
        gid: config.gid,
      })
    : undefined;
  const verifiedStage = stageArchive
    ? decodeHomeArchive(stageArchive, 'stage')
    : undefined;
  const imageId = docker(config, [
    'image',
    'inspect',
    '--format',
    '{{.Id}}',
    config.imageId,
  ])
    .toString()
    .trim();
  if (imageId !== config.imageId)
    throw new Error('Docker Home image unavailable');
  const suffix = randomUUID();
  const volume = `opendot-home-${suffix}`;
  const marker = randomUUID();
  const containerName = `opendot-home-stage-${suffix}`;
  let volumeCreated = false,
    containerCreated = false,
    publicationAttempted = false;
  const operation = beginComputerHomeOperation(fence);
  try {
    docker(config, [
      'volume',
      'create',
      '--label',
      `opendot.home.stage=${marker}`,
      '--label',
      `opendot.home.id=${fence.homeId}`,
      volume,
    ]);
    volumeCreated = true;
    if (!volumeOwned(config, volume, marker))
      throw new Error('Docker Home volume ownership unavailable');
    docker(config, [
      'create',
      '--name',
      containerName,
      '--network',
      'none',
      '--pull',
      'never',
      '--user',
      `${config.uid}:${config.gid}`,
      '--mount',
      `type=volume,src=${volume},dst=/target`,
      config.imageId,
    ]);
    containerCreated = true;
    docker(
      config,
      ['cp', '-a', '-', `${containerName}:/target`],
      checkpoint.archive,
    );
    const readback = docker(config, [
      'cp',
      `${containerName}:/target/home`,
      '-',
    ]);
    if (
      JSON.stringify(normalize(decodeHomeArchive(readback, 'home'))) !==
      JSON.stringify(normalize(verified))
    )
      throw new Error('Docker Home restore verification failed');
    if (stageArchive && verifiedStage) {
      docker(
        config,
        ['cp', '-a', '-', `${containerName}:/target`],
        stageArchive,
      );
      const stageReadback = docker(config, [
        'cp',
        `${containerName}:/target/stage`,
        '-',
      ]);
      if (
        JSON.stringify(normalize(decodeHomeArchive(stageReadback, 'stage'))) !==
        JSON.stringify(normalize(verifiedStage))
      )
        throw new Error('Docker Home stage verification failed');
    }
    docker(config, ['rm', containerName]);
    containerCreated = false;
    assertVolumeStopped(config, original.volumeId);
    if (options?.signal?.aborted)
      throw new Error('Docker Home restore cancelled');
    assertComputerHomeFence(fence);
    publicationAttempted = true;
    const published = publishComputerHomeVolume(
      fence,
      original.volumeId,
      volume,
      revision,
    );
    finishComputerHomeOperation(fence, operation);
    return { ...published, digest: checkpoint.digest };
  } finally {
    // Never remove a volume if commit outcome could be uncertain.
    if (containerCreated) docker(config, ['rm', '-f', containerName]);
    if (
      volumeCreated &&
      !publicationAttempted &&
      volumeOwned(config, volume, marker)
    )
      docker(config, ['volume', 'rm', volume]);
  }
}

/** Collect only a stopped, fenced volume; a running writer or uncertain Docker
 * state fails closed. All runner paths must use this same fence before exposure. */
export function checkpointComputerHomeDocker(
  fence: ComputerHomeFence,
  expectedRevision: number,
  requestId: string,
  config: DockerHomeConfig,
  options?: { signal?: AbortSignal },
) {
  if (options?.signal?.aborted)
    throw new Error('Docker Home checkpoint cancelled');
  const current = assertComputerHomeFence(fence);
  if (!current.volumeId) throw new Error('Docker Home volume unavailable');
  const volume = current.volumeId;
  const homeLabel = docker(config, [
    'volume',
    'inspect',
    '--format',
    '{{ index .Labels "opendot.home.id" }}',
    volume,
  ])
    .toString()
    .trim();
  if (homeLabel !== fence.homeId)
    throw new Error('Docker Home volume ownership unavailable');
  assertVolumeStopped(config, volume);
  const name = `opendot-home-snapshot-${randomUUID()}`;
  let created = false;
  const operation = beginComputerHomeOperation(fence);
  try {
    docker(config, [
      'create',
      '--name',
      name,
      '--network',
      'none',
      '--pull',
      'never',
      '--user',
      `${config.uid}:${config.gid}`,
      '--mount',
      `type=volume,src=${volume},dst=/target,readonly`,
      config.imageId,
    ]);
    created = true;
    const archive = docker(config, ['cp', `${name}:/target/home`, '-']);
    docker(config, ['rm', name]);
    created = false;
    assertVolumeStopped(config, volume);
    if (options?.signal?.aborted)
      throw new Error('Docker Home checkpoint cancelled');
    const live = assertComputerHomeFence(fence);
    if (live.volumeId !== volume) throw new Error('Docker Home volume changed');
    finishComputerHomeOperation(fence, operation);
    return checkpointFencedComputerHomeArchive(
      fence,
      expectedRevision,
      requestId,
      archive,
    );
  } finally {
    if (created) docker(config, ['rm', '-f', name]);
  }
}

/** Release only after Docker confirms that no running container holds the volume.
 * A Docker error or uncertain Stop leaves the fence held indefinitely. */
export function releaseComputerHomeDockerFence(
  fence: ComputerHomeFence,
  config: DockerHomeConfig,
) {
  releaseComputerHomeFence(fence, (volume) => {
    const homeLabel = docker(config, [
      'volume',
      'inspect',
      '--format',
      '{{ index .Labels "opendot.home.id" }}',
      volume,
    ])
      .toString()
      .trim();
    if (homeLabel !== fence.homeId)
      throw new Error('Docker Home volume ownership unavailable');
    assertVolumeStopped(config, volume);
  });
}

/** Owner/session-authorized recovery after process death and Docker stop. */
export function recoverComputerHomeDockerFence(
  sessionId: string,
  ownerId: string,
  homeId: string,
  expectedEpoch: number,
  config: DockerHomeConfig,
) {
  return recoverComputerHomeFenceAfterStop(
    sessionId,
    ownerId,
    homeId,
    expectedEpoch,
    (id, published) => {
      const names = docker(config, [
        'volume',
        'ls',
        '--quiet',
        '--filter',
        `label=opendot.home.id=${id}`,
      ])
        .toString()
        .trim()
        .split('\n')
        .filter(Boolean);
      if (published && !names.includes(published))
        throw new Error('Docker Home volume ownership unavailable');
      for (const name of names) {
        if (!/^opendot-home-[0-9a-f-]{36}$/.test(name))
          throw new Error('Docker Home volume ownership unavailable');
        assertVolumeStopped(config, name);
      }
    },
  );
}
