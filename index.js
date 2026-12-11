/**
 * Claude Code → DeepSeek Harness bridge — synchronous build.
 *
 * Reads Claude Code's artifacts straight out of `~/.claude` and feeds them to
 * dsh's system prompt. No copying, no symlinks, no migration:
 *
 *   - Memory              `~/.claude/projects/<project>/memory/*.md`
 *   - Skills catalog      `~/.claude/skills/<name>/SKILL.md`
 *   - Global instructions `~/.claude/CLAUDE.md`
 *
 * Why this fork exists
 * --------------------
 * Upstream `dsh-plugin-claude-bridge@0.1.1` declares its prompt providers as
 * `async` functions. dsh 0.2.x types the provider as
 *
 *     text: string | ((context) => string)
 *
 * — a *synchronous* string return. A Promise reaches the assembler instead of
 * a string, and the first `text.indexOf(...)` throws:
 *
 *     dsh: UNKNOWN: text.indexOf is not a function
 *
 * Every provider here is synchronous, and the whole file is one unit so there
 * is no cross-module async left to fall out of sync.
 *
 * The second fix is `encodeProjectPath`. Upstream stripped the colon and then
 * replaced separators, so `C:\dev\app` became `C-dev-app`; Claude Code itself
 * replaces *every* non-alphanumeric character, giving `C--dev-app`. One hyphen
 * off means the memory directory is never found.
 *
 * @module dsh-claude-bridge-sync
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Plugin name for dsh diagnostics. */
export const name = 'claude-bridge-sync';

/** Required dsh services. */
export const inject = ['systemPrompt'];

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

/**
 * Parse YAML frontmatter from a Claude Code markdown file.
 * Only top-level `key: value` pairs and indented continuations are supported —
 * that covers every memory and SKILL.md file Claude Code writes.
 */
export function parseFrontmatter(content) {
    const match = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/);
    if (!match)
        return { meta: {}, body: content };
    const meta = {};
    let currentKey = '';
    let currentValue = '';
    for (const line of match[1].split(/\r?\n/)) {
        const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
        if (kv) {
            if (currentKey)
                meta[currentKey] = currentValue.trim();
            currentKey = kv[1];
            currentValue = kv[2];
        }
        else if (line.match(/^\s+/) && currentKey) {
            currentValue += ' ' + line.trim();
        }
    }
    if (currentKey)
        meta[currentKey] = currentValue.trim();
    return { meta, body: match[2].trim() };
}

/**
 * Extract `metadata.type`, tolerating both flat and nested frontmatter.
 *
 * The nested form flattens to a single line like
 *
 *     node_type: memory type: user originSessionId: ...
 *
 * so a bare `/type:\s*(\w+)/` matches `node_type: memory` first and reports
 * every memory as type `memory` — which silently collapses the sort order.
 * Anchoring on a leading boundary makes the real `type:` win.
 */
export function extractMetadataType(meta) {
    if (typeof meta.type === 'string')
        return meta.type;
    if (meta.metadata !== undefined) {
        const typeMatch = String(meta.metadata).match(/(?:^|\s)type:\s*(\w+)/);
        if (typeMatch)
            return typeMatch[1];
    }
    return 'unknown';
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

/**
 * Encode a filesystem path into Claude Code's project directory key.
 * Claude Code replaces every non-alphanumeric character with a dash, so
 * `C:\dev\app` → `C--dev-app` (colon and each backslash become their own dash).
 */
export function encodeProjectPath(path) {
    return path.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * Load every memory file in a directory, sorted by type priority:
 * feedback > project > reference > user > unknown. `MEMORY.md` is the index and
 * is deliberately skipped — the index describes memories, the memories are the
 * content.
 */
export function loadMemories(dir) {
    let entries;
    try {
        entries = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md');
    }
    catch {
        return [];
    }
    const memories = [];
    for (const file of entries) {
        try {
            const content = readFileSync(join(dir, file), 'utf8');
            const { meta, body } = parseFrontmatter(content);
            if (body.length === 0)
                continue;
            memories.push({
                name: meta.name ?? file.replace(/\.md$/, ''),
                description: meta.description ?? '',
                type: extractMetadataType(meta),
                content: body,
                sourcePath: join(dir, file),
            });
        }
        catch {
            // Unreadable file — skip it, one bad file must not break the prompt.
        }
    }
    // Who the user is, and how to talk to them, outranks any fact about a tool.
    const typePriority = { user: 0, feedback: 1, project: 2, reference: 3 };
    memories.sort((a, b) => (typePriority[a.type] ?? 99) - (typePriority[b.type] ?? 99));
    return memories;
}

/** Memory types that describe the person, not a project — always inlined. */
const CORE_TYPES = new Set(['user', 'feedback']);

/**
 * Render memories into a system-prompt block.
 *
 * Two tiers, because a flat byte budget starves the important end:
 *
 *   - `user` / `feedback` — the identity and voice profile. Always rendered in
 *     full. Losing these is what makes the agent feel like a stranger.
 *   - everything else — a one-line index. The full text is still on disk and
 *     can be read on request, so a long tail of project notes can never crowd
 *     out who the user is.
 *
 * `maxBytes` (counted in string length, not encoded size) caps the *index*
 * tier only. Core memories are never truncated — an oversized profile is a
 * prompt worth paying for.
 */
export function renderMemories(memories, maxBytes) {
    if (memories.length === 0)
        return '';
    const lines = ['# Agent Memory (from Claude Code)', ''];
    const core = memories.filter((m) => CORE_TYPES.has(m.type));
    const rest = memories.filter((m) => !CORE_TYPES.has(m.type));

    let coreChars = 0;
    for (const mem of core) {
        const block = [
            `## ${mem.name}`,
            mem.description ? `> ${mem.description}` : '',
            '',
            mem.content,
            '',
        ].filter(Boolean).join('\n');
        lines.push(...block.split('\n'));
        coreChars += block.length;
    }

    const indexBudget = Math.max(0, maxBytes - coreChars);
    const indexLines = [];
    let used = 0;
    for (const mem of rest) {
        const line = `- **${mem.name}** (${mem.type}): ${mem.description || '(no description)'}`;
        if (used + line.length > indexBudget)
            break;
        indexLines.push(line);
        used += line.length;
    }
    if (indexLines.length > 0) {
        lines.push('## Other memories (index — full text on disk)',
            '',
            'Read the file under `~/.claude/projects/<project>/memory/` when one is relevant.',
            '',
            ...indexLines,
            '');
    }
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

/** Find `<root>/<name>/SKILL.md` bundles and `<root>/<name>.md` flat skills. */
function discoverSkillPaths(root) {
    let entries;
    try {
        entries = readdirSync(root);
    }
    catch {
        return [];
    }
    const paths = [];
    for (const entry of entries) {
        const fullPath = join(root, entry);
        try {
            const stat = statSync(fullPath);
            if (stat.isDirectory()) {
                const skillFile = join(fullPath, 'SKILL.md');
                if (existsSync(skillFile))
                    paths.push(skillFile);
            }
            else if (stat.isFile() && entry.endsWith('.md') && entry !== 'MEMORY.md') {
                paths.push(fullPath);
            }
        }
        catch {
            // Inaccessible entry — skip.
        }
    }
    return paths;
}

/** Load skills from one or more roots. */
export function loadSkills(dirs) {
    const skills = [];
    for (const dir of dirs) {
        for (const skillPath of discoverSkillPaths(dir)) {
            try {
                const content = readFileSync(skillPath, 'utf8');
                const { meta, body } = parseFrontmatter(content);
                if (body.length === 0)
                    continue;
                skills.push({
                    name: meta.name ?? skillPath.split(/[/\\]/).pop()?.replace(/\.md$/, '') ?? 'unknown',
                    description: meta.description ?? '',
                    argumentHint: meta['argument-hint'],
                    level: meta.level ? parseInt(meta.level, 10) : undefined,
                    content: body,
                    sourcePath: skillPath,
                });
            }
            catch {
                // Unreadable skill — skip.
            }
        }
    }
    return skills;
}

/** Render the skill catalog: names and descriptions only, to keep context lean. */
export function renderSkillCatalog(skills) {
    if (skills.length === 0)
        return '';
    const lines = [
        '# Available Skills (from Claude Code)',
        '',
        'These skills are loaded from Claude Code. Invoke them by name when relevant.',
        '',
    ];
    for (const skill of skills.sort((a, b) => (a.level ?? 99) - (b.level ?? 99))) {
        const hint = skill.argumentHint ? ` \`${skill.argumentHint}\`` : '';
        lines.push(`- **${skill.name}**${hint}: ${skill.description}`);
    }
    return lines.join('\n');
}

/** Render one skill's full body, for injection when it is invoked. */
export function renderSkillContent(skill) {
    return `# Skill: ${skill.name}\n\n${skill.content}`;
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

/**
 * Register three system-prompt contributions:
 *   1. `claude-bridge-sync:memory` — memories for the current project
 *   2. `claude-bridge-sync:skills` — skill catalog
 *   3. `claude-bridge-sync:global` — `~/.claude/CLAUDE.md`
 *
 * Every `text` provider returns a string synchronously.
 */
export function apply(ctx, config = {}) {
    const claudeHome = config.claudeHome ?? join(homedir(), '.claude');
    const projectKey = config.projectKey ?? encodeProjectPath(process.cwd());
    const maxMemoryBytes = config.maxMemoryBytes ?? 16384;
    const maxSkills = config.maxSkills ?? 30;
    const enableMemory = config.enableMemory !== false;
    const enableSkills = config.enableSkills !== false;
    const enableGlobal = config.enableGlobalInstructions !== false;

    const memoryDir = join(claudeHome, 'projects', projectKey, 'memory');
    const skillsDirs = [join(claudeHome, 'skills'), ...(config.extraSkillDirs ?? [])];
    const globalClaudeMd = join(claudeHome, 'CLAUDE.md');

    if (enableMemory && ctx.systemPrompt?.context) {
        ctx.systemPrompt.context({
            name: 'claude-bridge-sync:memory',
            order: 120,
            text: () => {
                try {
                    return renderMemories(loadMemories(memoryDir), maxMemoryBytes);
                }
                catch {
                    return '';
                }
            },
        });
    }

    if (enableSkills && ctx.systemPrompt?.context) {
        ctx.systemPrompt.context({
            name: 'claude-bridge-sync:skills',
            order: 121,
            text: () => {
                try {
                    return renderSkillCatalog(loadSkills(skillsDirs).slice(0, maxSkills));
                }
                catch {
                    return '';
                }
            },
        });
    }

    if (enableGlobal && ctx.systemPrompt?.section) {
        ctx.systemPrompt.section({
            name: 'claude-bridge-sync:global',
            order: 5,
            text: () => {
                try {
                    const content = readFileSync(globalClaudeMd, 'utf8');
                    return content.length > 0
                        ? `# Global Instructions (from Claude Code)\n\n${content}`
                        : '';
                }
                catch {
                    return '';
                }
            },
        });
    }
}

export default { name, inject, apply };
