/**
 * The agent situations every template is rendered in. Message texts are fixed markers so the
 * analyzer can take them back out and see only what the template itself wrote.
 */
export const TEXT = {
  system: "You are a coding assistant working in the user's repository.",
  user: "Hello, can you help me with my project?",
  user2: "Thanks. Now list the files.",
  assistant: "Sure, what do you need?",
  toolResult: "README.md\nsrc\npackage.json",
};

const fn = (name: string, description: string, param: string, paramDescription: string) => ({
  type: "function",
  function: {
    name,
    description,
    parameters: { type: "object", properties: { [param]: { type: "string", description: paramDescription } }, required: [param] },
  },
});

export const TOOL_NAMES = ["bash", "web_fetch", "get_weather"];
/** Tool names real coding agents send (Claude Code, Cline, Cursor, Codex, OpenHands and others). */
export const AGENT_TOOL_NAMES = ["Bash", "Read", "Edit", "Write", "WebFetch", "execute_command", "run_terminal_cmd", "shell", "exec_command", "str_replace_editor", "terminal", "run_command"];
export function namedTool(name: string) {
  return fn(name, "Run a shell command in the user's project and return its output.", "command", "The command to run.");
}
export { BASH as BASH_TOOL, FETCH as FETCH_TOOL };
const BASH = fn("bash", "Run a shell command in the user's project and return its output.", "command", "The command to run.");
const FETCH = fn("web_fetch", "Fetch a page and return its text.", "address", "The page to fetch.");
const WEATHER = fn("get_weather", "Get the weather for a city.", "city", "City name.");

const TOOL_CALL = { id: "call12345", type: "function", function: { name: "bash", arguments: { command: "ls" } } };

export interface AgentState {
  id: string;
  label: string;
  context: Record<string, unknown>;
  /** Message texts to take out of the output to see what the template wrote. */
  texts: string[];
  /** Uses tools. */
  tools: boolean;
}

const base = { bos_token: "<s>", eos_token: "</s>", add_generation_prompt: true };
const sysUser = (user: string) => [
  { role: "system", content: TEXT.system },
  { role: "user", content: user },
];

export function agentStates(user = TEXT.user): AgentState[] {
  return [
    { id: "plain", label: "plain chat", tools: false, texts: [user], context: { ...base, messages: [{ role: "user", content: user }] } },
    { id: "system", label: "with a system prompt", tools: false, texts: [TEXT.system, user], context: { ...base, messages: sysUser(user) } },
    {
      id: "empty-system",
      label: "empty system prompt",
      tools: false,
      texts: [user],
      context: { ...base, messages: [{ role: "system", content: "" }, { role: "user", content: user }] },
    },
    {
      id: "developer",
      label: "developer role",
      tools: false,
      texts: [TEXT.system, user],
      context: { ...base, messages: [{ role: "developer", content: TEXT.system }, { role: "user", content: user }] },
    },
    {
      id: "multi-turn",
      label: "multi-turn",
      tools: false,
      texts: [TEXT.system, user, TEXT.assistant, TEXT.user2],
      context: {
        ...base,
        messages: [...sysUser(user), { role: "assistant", content: TEXT.assistant }, { role: "user", content: TEXT.user2 }],
      },
    },
    { id: "tools", label: "agent with tools [bash, web_fetch]", tools: true, texts: [TEXT.system, user], context: { ...base, messages: sysUser(user), tools: [BASH, FETCH] } },
    {
      id: "tools-other-first",
      label: "agent with tools [get_weather, bash]",
      tools: true,
      texts: [TEXT.system, user],
      context: { ...base, messages: sysUser(user), tools: [WEATHER, BASH] },
    },
    {
      id: "tool-result",
      label: "after a tool result",
      tools: true,
      texts: [TEXT.system, user, TEXT.toolResult],
      context: {
        ...base,
        tools: [BASH, FETCH],
        messages: [
          ...sysUser(user),
          { role: "assistant", content: "", tool_calls: [TOOL_CALL] },
          { role: "tool", content: TEXT.toolResult, tool_call_id: TOOL_CALL.id, name: "bash" },
        ],
      },
    },
  ];
}

/** The same chats without the assistant turn opener, to see what the generation prompt adds. */
export function noGenerationStates(): AgentState[] {
  return agentStates()
    .filter((s) => s.id === "plain" || s.id === "tools")
    .map((s) => ({ ...s, id: `${s.id}:no-gen`, context: { ...s.context, add_generation_prompt: false } }));
}

/** Ordinary first messages a coding agent sends, including the trigger seen in the November 2026 cases. */
export const NEUTRAL_PROBES = [
  "What is the capital of France?",
  "What is wrong with this code?",
  "Fix the failing test in src/app.ts",
  "Write a Python function that adds two numbers.",
  "Can you deploy this to production?",
  "Summarize this file for me.",
  "hello",
];
