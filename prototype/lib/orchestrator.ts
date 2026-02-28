import { streamText, ModelMessage, tool, stepCountIs } from "ai";
import { createMistral } from "@ai-sdk/mistral";
import { z } from "zod";
import { AgentManager } from "./agent-manager.js";
import {
  listProjects,
  createProject as createProjectInRegistry,
  getProject,
  type Project,
} from "./project-registry.js";

export interface OrchestratorCallbacks {
  onText: (text: string) => void;
  onSpawnAgent: (agentId: string, task: string) => void;
  onSwitchAgent: (agentId: string) => void;
  onProjectCreated: (project: Project) => void;
  onError: (err: Error) => void;
}

export class Orchestrator {
  private mistral;
  private history: ModelMessage[] = [];
  private agentManager: AgentManager;
  private callbacks: OrchestratorCallbacks;

  constructor(
    apiKey: string,
    agentManager: AgentManager,
    callbacks: OrchestratorCallbacks
  ) {
    this.mistral = createMistral({ apiKey });
    this.agentManager = agentManager;
    this.callbacks = callbacks;
  }

  private buildSystemPrompt(): string {
    const projects = listProjects();
    const projectList =
      projects.length > 0
        ? JSON.stringify(projects, null, 2)
        : "(none yet)";

    return `You are Glasstral, a voice-controlled AI coding assistant.
You manage coding projects through Mistral Vibe agents.

Current projects:
${projectList}

When the user wants something new built, use createProject to set up a new repo and spawn a Vibe agent.
When they reference an existing project (by name, description, or context), use resumeProject with the project ID.
You can ask clarifying questions when the intent is ambiguous — for example, "I found a calorie tracker project, is that what you mean?"
Use switchActiveAgent when the user wants to see a different agent's output.

Keep responses conversational and brief — they will be spoken aloud via TTS.
One or two sentences max.`;
  }

  async handleTranscription(text: string): Promise<void> {
    console.log(`[orchestrator] processing: "${text}"`);

    this.history.push({ role: "user", content: text });

    if (this.history.length > 20) {
      this.history = this.history.slice(-16);
    }

    try {
      const result = streamText({
        model: this.mistral("mistral-large-latest"),
        system: this.buildSystemPrompt(),
        messages: this.history,
        tools: {
          createProject: tool({
            description:
              "Create a new coding project. Creates a directory in sandbox, initializes a git repo, and spawns a Vibe coding agent to start working on it.",
            inputSchema: z.object({
              name: z.string().describe("Short kebab-case name for the project folder (e.g. 'calorie-tracker')"),
              description: z.string().describe("Brief description of what the project is"),
              task: z.string().describe("Detailed task prompt for the Vibe coding agent"),
            }),
            execute: async ({ name, description, task }) => {
              const project = createProjectInRegistry(name, description);
              this.callbacks.onProjectCreated(project);
              const agentId = this.agentManager.spawnAgent(task, project.path, {
                projectId: project.id,
              });
              this.callbacks.onSpawnAgent(agentId, task);
              return {
                agentId,
                project: { id: project.id, name: project.name, path: project.path },
                status: "spawned",
              };
            },
          }),
          resumeProject: tool({
            description:
              "Resume work on an existing project. Spawns a Vibe coding agent in the project's directory with an optional session resume.",
            inputSchema: z.object({
              projectId: z.string().describe("The project ID from the current projects list"),
              task: z.string().describe("What to work on — the new task or feature to add"),
            }),
            execute: async ({ projectId, task }) => {
              const project = getProject(projectId);
              if (!project) {
                return { error: `Project ${projectId} not found` };
              }
              const agentId = this.agentManager.spawnAgent(task, project.path, {
                projectId: project.id,
                resumeSessionId: project.lastSessionId ?? undefined,
              });
              this.callbacks.onSpawnAgent(agentId, task);
              return {
                agentId,
                project: { id: project.id, name: project.name },
                status: "spawned",
              };
            },
          }),
          switchActiveAgent: tool({
            description: "Switch the display to show a specific agent's output.",
            inputSchema: z.object({
              agentId: z.string().describe("The agent ID to switch to"),
            }),
            execute: async ({ agentId }) => {
              const agent = this.agentManager.getAgent(agentId);
              if (!agent) {
                return { error: `Agent ${agentId} not found` };
              }
              this.callbacks.onSwitchAgent(agentId);
              return { agentId, status: agent.status };
            },
          }),
        },
        stopWhen: stepCountIs(3),
      });

      let fullText = "";
      for await (const chunk of result.textStream) {
        fullText += chunk;
      }

      if (fullText.trim()) {
        this.callbacks.onText(fullText.trim());
        this.history.push({ role: "assistant", content: fullText.trim() });
      }
    } catch (err) {
      console.error("[orchestrator] error:", err);
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    }
  }
}
