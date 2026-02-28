import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { execFileSync } from "child_process";

export interface Project {
  id: string;
  name: string;
  description: string;
  path: string;
  createdAt: string;
  lastSessionId: string | null;
}

interface Registry {
  projects: Project[];
}

const SANDBOX_DIR = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../sandbox"
);
const REGISTRY_PATH = path.join(SANDBOX_DIR, "projects.json");

function readRegistry(): Registry {
  try {
    const data = fs.readFileSync(REGISTRY_PATH, "utf-8");
    return JSON.parse(data);
  } catch {
    return { projects: [] };
  }
}

function writeRegistry(registry: Registry): void {
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2));
}

export function listProjects(): Project[] {
  return readRegistry().projects;
}

export function getProject(id: string): Project | undefined {
  return readRegistry().projects.find((p) => p.id === id);
}

export function createProject(name: string, description: string): Project {
  const registry = readRegistry();
  const projectDir = path.join(SANDBOX_DIR, name);

  fs.mkdirSync(projectDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: projectDir, stdio: "ignore" });

  const project: Project = {
    id: randomUUID().slice(0, 8),
    name,
    description,
    path: projectDir,
    createdAt: new Date().toISOString(),
    lastSessionId: null,
  };

  registry.projects.push(project);
  writeRegistry(registry);

  return project;
}

export function updateProjectSession(id: string, sessionId: string): void {
  const registry = readRegistry();
  const project = registry.projects.find((p) => p.id === id);
  if (project) {
    project.lastSessionId = sessionId;
    writeRegistry(registry);
  }
}
