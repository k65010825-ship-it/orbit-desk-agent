import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'durable-effective-skills-parity-'),
);
const dataDir = path.join(root, 'data');
const storeDir = path.join(dataDir, 'db');
const groupsDir = path.join(dataDir, 'groups');
const externalDir = path.join(root, 'external-claude');
const projectRoot = path.join(root, 'project-root');

for (const dir of [
  dataDir,
  storeDir,
  groupsDir,
  externalDir,
  path.join(projectRoot, 'container', 'skills'),
]) {
  fs.mkdirSync(dir, { recursive: true });
}

vi.mock('../src/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  DATA_DIR: dataDir,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/runtime-config.js', async (original) => {
  const actual = await original<Record<string, unknown>>();
  return {
    ...actual,
    getEffectiveExternalDir: () => externalDir,
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { buildAgentCapabilityPreview } =
  await import('../src/agent-capability-preview.js');
const { buildClaudeContextPlan } =
  await import('../src/claude-context-resolver.js');
const { pluginSkillLayers } =
  await import('../src/effective-skill-resolver.js');
const { loadUserPlugins } = await import('../src/plugin-utils.js');
const {
  resolveDurableEffectiveSkills,
  renderEffectiveSkillsIndexBlock,
  readBoundedSkillFile,
  createDurableEffectiveSkillsTools,
} = await import('../src/personal-agent/durable-effective-skills.js');

function writeSkillFile(
  layerRoot: string,
  id: string,
  description: string,
  body: string,
  options: { disabled?: boolean; extraFiles?: Record<string, string> } = {},
) {
  const dir = path.join(layerRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  const filename = options.disabled ? 'SKILL.md.disabled' : 'SKILL.md';
  fs.writeFileSync(
    path.join(dir, filename),
    [
      '---',
      `name: ${id}`,
      `description: ${description}`,
      '---',
      '',
      body,
    ].join('\n'),
  );
  for (const [rel, content] of Object.entries(options.extraFiles ?? {})) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  return dir;
}

const OWNER_ID = 'admin-owner-1';
const WORKSPACE_JID = 'web:skills-parity';
const WORKSPACE_FOLDER = 'skills-parity';

beforeAll(() => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: OWNER_ID,
    username: 'skills_admin',
    password_hash: 'fixture',
    display_name: 'Skills Admin',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
  db.setRegisteredGroup(WORKSPACE_JID, {
    name: 'Skills Parity',
    folder: WORKSPACE_FOLDER,
    created_by: OWNER_ID,
    executionMode: 'host',
    added_at: now,
    is_home: false,
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Durable 6-layer Effective Skills parity & security', () => {
  test('matches capability preview and Coding Agent 6-layer precedence and definition hashes', () => {
    const pluginRoot = path.join(
      dataDir,
      'plugins',
      'runtime',
      OWNER_ID,
      'snapshots',
      'snap-1',
      'market',
      'ops-plugin',
    );
    fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'ops-plugin' }),
    );
    fs.mkdirSync(path.join(dataDir, 'plugins', 'users', OWNER_ID), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(dataDir, 'plugins', 'users', OWNER_ID, 'plugins.json'),
      JSON.stringify({
        schemaVersion: 1,
        enabled: {
          'ops-plugin@market': {
            enabled: true,
            marketplace: 'market',
            plugin: 'ops-plugin',
            snapshot: 'snap-1',
            enabledAt: '2026-08-01T00:00:00.000Z',
          },
        },
      }),
    );

    const builtinDir = path.join(dataDir, 'builtin-skills');
    const hostDir = path.join(externalDir, 'skills');
    const projSkillsDir = path.join(projectRoot, 'container', 'skills');
    const managedDir = path.join(dataDir, 'skills', OWNER_ID);
    const workspaceDir = path.join(
      groupsDir,
      WORKSPACE_FOLDER,
      '.claude',
      'skills',
    );
    const pluginSkillsDir = path.join(pluginRoot, 'skills');

    writeSkillFile(builtinDir, 'layered', 'builtin desc', '# Builtin body');
    writeSkillFile(hostDir, 'layered', 'host desc', '# Host body');
    writeSkillFile(hostDir, 'host-only', 'host only desc', '# Host only');
    writeSkillFile(projSkillsDir, 'layered', 'project desc', '# Project body');
    writeSkillFile(managedDir, 'layered', 'managed desc', '# Managed body');
    writeSkillFile(
      workspaceDir,
      'layered',
      'workspace wins',
      '# Workspace body <tag>',
      {
        extraFiles: {
          'references/guide.md': '# Detailed Reference Guide',
        },
      },
    );
    writeSkillFile(
      managedDir,
      'disabled-shadow',
      'should not win',
      '# Disabled',
      { disabled: true },
    );
    writeSkillFile(
      projSkillsDir,
      'disabled-shadow',
      'project remains active',
      '# Project fallback',
    );
    writeSkillFile(
      pluginSkillsDir,
      'deploy',
      'plugin deploy guide',
      '# Plugin deploy body',
    );

    const profile = db.createAgentProfile({
      ownerUserId: OWNER_ID,
      name: 'Parity Profile',
      runtimePolicy: {
        context: { source: 'host_claude' },
        skills: {
          mode: 'inherit',
          ids: [],
          host: { mode: 'inherit', ids: [] },
        },
        mcp: { mode: 'inherit', ids: [] },
      },
    });
    db.assignWorkspaceAgentProfile(WORKSPACE_FOLDER, profile.id);

    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    try {
      const durable = resolveDurableEffectiveSkills({
        ownerUserId: OWNER_ID,
        workspaceJid: WORKSPACE_JID,
        groupFolder: WORKSPACE_FOLDER,
      });

      const preview = buildAgentCapabilityPreview({
        profile,
        workspace: {
          jid: WORKSPACE_JID,
          group: db.getRegisteredGroup(WORKSPACE_JID)!,
        },
        ownerRole: 'admin',
      });

      const claudePlan = buildClaudeContextPlan({
        executionMode: 'host',
        group: db.getRegisteredGroup(WORKSPACE_JID)!,
        externalClaudeDir: externalDir,
        projectRoot,
        dataDir,
        hostSkillPolicy: { mode: 'inherit', ids: [] },
        managedSkillPolicy: { mode: 'inherit', ids: [] },
        pluginSkillLayers: pluginSkillLayers(
          loadUserPlugins(OWNER_ID, { runtime: 'host' }),
        ),
      });

      expect(durable.manifest.selected.map((s) => [s.id, s.source])).toEqual([
        ['disabled-shadow', 'project'],
        ['host-only', 'host'],
        ['layered', 'workspace'],
        ['ops-plugin:deploy', 'plugin'],
      ]);
      expect(
        preview.skills.entries.map((entry) => [entry.id, entry.source]),
      ).toEqual(durable.manifest.selected.map((s) => [s.id, s.source]));
      expect(preview.skills.conflicts).toEqual(durable.manifest.conflicts);
      expect(preview.skills.manifestHash).toBe(durable.manifest.hash);
      expect(
        claudePlan.effectiveSkills.selected.map((s) => ({
          id: s.id,
          source: s.source,
          hash: s.definitionHash,
        })),
      ).toEqual(
        durable.manifest.selected.map((s) => ({
          id: s.id,
          source: s.source,
          hash: s.definitionHash,
        })),
      );

      // Compact index omits full SKILL.md bodies and escapes XML metacharacters.
      const indexBlock = renderEffectiveSkillsIndexBlock(
        durable.manifest,
        durable.descriptions,
      );
      expect(indexBlock).toContain('<effective_skills_index');
      expect(indexBlock).toContain('ops-plugin:deploy');
      expect(indexBlock).not.toContain('# Workspace body');
      expect(indexBlock).not.toContain('# Plugin deploy body');

      // Bounded truncation check
      const tightIndex = renderEffectiveSkillsIndexBlock(
        durable.manifest,
        durable.descriptions,
        { maxSkills: 2, maxChars: 600 },
      );
      expect(tightIndex).toContain('"truncated":true');
    } finally {
      cwdSpy.mockRestore();
    }
  });

  test('read_effective_skill reads SKILL.md & nested reference files, detects stale hashes, and blocks traversal/symlinks/oversize', async () => {
    const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
    try {
      const { manifest } = resolveDurableEffectiveSkills({
        ownerUserId: OWNER_ID,
        workspaceJid: WORKSPACE_JID,
        groupFolder: WORKSPACE_FOLDER,
      });
      const layered = manifest.selected.find((entry) => entry.id === 'layered')!;
      expect(layered).toBeDefined();

      let postChecks = 0;
      const [readSkill] = createDurableEffectiveSkillsTools({
        ownerUserId: OWNER_ID,
        workspaceJid: WORKSPACE_JID,
        groupFolder: WORKSPACE_FOLDER,
        authorizeTool: async () => () => {
          postChecks += 1;
        },
      });

      const fakeApi = {
        conversationId: 1 as any,
        taskId: 11,
        callId: 'call-1',
      } as any;

      const defaultRead = await readSkill.execute(
        {
          skill_id: 'layered',
          expected_definition_hash: layered.definitionHash,
        },
        fakeApi,
        {} as any,
      );
      const parsedDefault = JSON.parse(
        (defaultRead.output[0] as { text: string }).text,
      );
      expect(parsedDefault.source).toBe('workspace');
      expect(parsedDefault.path).toBe('SKILL.md');
      expect(parsedDefault.content).toContain('# Workspace body <tag>');
      expect(postChecks).toBe(1);

      const refRead = await readSkill.execute(
        { skill_id: 'layered', relative_path: 'references/guide.md' },
        fakeApi,
        {} as any,
      );
      const parsedRef = JSON.parse(
        (refRead.output[0] as { text: string }).text,
      );
      expect(parsedRef.path).toBe('references/guide.md');
      expect(parsedRef.content).toBe('# Detailed Reference Guide');

      // Stale hash rejected cleanly
      await expect(
        readSkill.execute(
          {
            skill_id: 'layered',
            expected_definition_hash: '0'.repeat(64),
          },
          fakeApi,
          {} as any,
        ),
      ).rejects.toThrow('SKILL_DEFINITION_STALE');

      // Non-existent / excluded skill rejected
      await expect(
        readSkill.execute({ skill_id: 'disabled-missing' }, fakeApi, {} as any),
      ).rejects.toThrow('Effective skill not found');

      // Path traversal / absolute / drive / NUL rejections
      for (const badPath of [
        '../secret.txt',
        'references/../../secret.txt',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        'SKILL.md\0.txt',
      ]) {
        expect(() => readBoundedSkillFile(layered.path, badPath)).toThrow();
      }

      // Symlink components must be rejected fail-closed.
      const realLstatSync = fs.lstatSync;
      const symlinkSpy = vi
        .spyOn(fs, 'lstatSync')
        .mockImplementation((target, ...rest) => {
          const stat = realLstatSync(target, ...(rest as []));
          if (String(target).endsWith(`${path.sep}guide.md`)) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              isSymbolicLink: () => true,
            });
          }
          return stat;
        });
      try {
        expect(() =>
          readBoundedSkillFile(layered.path, 'references/guide.md'),
        ).toThrow(/Symlinks are not permitted/);
      } finally {
        symlinkSpy.mockRestore();
      }

      // Oversized > 64 KiB rejection
      fs.writeFileSync(
        path.join(layered.path, 'huge.txt'),
        'x'.repeat(65_537),
      );
      expect(() => readBoundedSkillFile(layered.path, 'huge.txt')).toThrow(
        /64 KiB/,
      );
    } finally {
      cwdSpy.mockRestore();
    }
  });
});
