# Vibe Skills & Auto-Approve Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Isolate Glasstral's Vibe instances from `~/.vibe/` by using a repo-housed `vibe-home/` directory with skills support and global auto-approve.

**Architecture:** Set `VIBE_HOME` env var when spawning Vibe processes, pointing to `vibe-home/` at the repo root. This makes Vibe ignore `~/.vibe/` entirely and use `vibe-home/config.toml` for config and `vibe-home/skills/` for skills. Auto-approve is set globally in `config.toml`.

**Tech Stack:** Mistral Vibe CLI, TypeScript, TOML config

---

### Task 1: Create `vibe-home/` Directory Structure

**Files:**
- Create: `vibe-home/config.toml`
- Create: `vibe-home/skills/.gitkeep`

**Step 1: Create `vibe-home/config.toml`**

Create `vibe-home/config.toml`:
```toml
# Glasstral Vibe configuration
# All Vibe instances spawned by Glasstral use this as VIBE_HOME
auto_approve = true
active_model = "devstral-2"
```

**Step 2: Create `vibe-home/skills/.gitkeep`**

Create empty `vibe-home/skills/.gitkeep` so the skills directory is tracked by git.

**Step 3: Commit**

```bash
git add vibe-home/config.toml vibe-home/skills/.gitkeep
git commit -m "feat: add vibe-home with auto-approve config and skills directory"
```

---

### Task 2: Add `vibe-home/.env` to `.gitignore`

**Files:**
- Modify: `.gitignore`

**Step 1: Append vibe-home/.env pattern**

Add to `.gitignore`:
```
vibe-home/.env
```

**Step 2: Commit**

```bash
git add .gitignore
git commit -m "chore: gitignore vibe-home/.env for API keys"
```

---

### Task 3: Update Agent Manager to Use `VIBE_HOME`

**Files:**
- Modify: `prototype/lib/agent-manager.ts`

**Step 1: Add path import**

At `prototype/lib/agent-manager.ts:1`, add `path` import. Change:
```typescript
import { spawn, ChildProcess } from "child_process";
```
To:
```typescript
import { spawn, ChildProcess } from "child_process";
import path from "path";
```

**Step 2: Add `VIBE_HOME` constant**

After the `VibeMessage` interface (after line 25), add:
```typescript
const VIBE_HOME = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../../vibe-home"
);
```

This resolves from `prototype/lib/` → up to `prototype/` → up to repo root → into `vibe-home/`.

**Step 3: Inject `VIBE_HOME` into spawn env**

At `prototype/lib/agent-manager.ts:58-61`, change:
```typescript
    const proc = spawn("vibe", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
```
To:
```typescript
    const proc = spawn("vibe", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, VIBE_HOME },
    });
```

**Step 4: Verify it compiles**

Run: `cd prototype && npx tsc --noEmit`
Expected: No errors

**Step 5: Commit**

```bash
git add prototype/lib/agent-manager.ts
git commit -m "feat: inject VIBE_HOME env to isolate vibe instances from ~/.vibe"
```
