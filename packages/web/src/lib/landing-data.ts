import { diff, type Profile, SCHEMA_VERSION } from "@ymmv/shared";

// Request-invariant landing samples and transcript, computed once per Worker isolate instead of
// per SSR request. Kept clearly fictional (mascots) so the landing renders independently of D1.

export const OCTOCAT: Profile = {
  schema_version: SCHEMA_VERSION,
  handle: "octocat",
  entries: [
    { key: "editor", value: "Neovim" },
    { key: "os", value: "macOS 15.2" },
    { key: "shell", value: "fish" },
    { key: "prompt", value: "Starship" },
    { key: "terminal", value: "Ghostty" },
    { key: "browser", value: "Zen" },
    { key: "window-manager", value: "Aerospace" },
    { key: "font", value: "Berkeley Mono" },
    { key: "theme", value: "Catppuccin Mocha" },
    { key: "multiplexer", value: "tmux" },
    { key: "version-manager", value: "mise" },
    // dotfiles is a curated stack key — keep the example grouped exactly like a live profile
    { key: "dotfiles", value: "https://github.com/octocat/dotfiles" },
    { key: "ai-tool", value: "Claude Code" },
  ],
  extras: [{ label: "Keyboard", value: "HHKB Pro 2" }],
  updated_at: "2026-06-28T00:00:00.000Z",
};

const PREVIEW_KEYS = new Set(["editor", "os", "shell", "terminal", "font", "dotfiles", "ai-tool"]);

export const OCTOCAT_PREVIEW: Profile = {
  ...OCTOCAT,
  entries: OCTOCAT.entries.filter((e) => PREVIEW_KEYS.has(e.key)),
  extras: [],
};

export const PREVIEW_MORE =
  OCTOCAT.entries.length - OCTOCAT_PREVIEW.entries.length + OCTOCAT.extras.length;

const HUBOT: Profile = {
  schema_version: SCHEMA_VERSION,
  handle: "hubot",
  entries: [
    { key: "editor", value: "Helix" },
    { key: "os", value: "macOS 15.2" },
    { key: "shell", value: "fish" },
    { key: "prompt", value: "Starship" },
    { key: "terminal", value: "WezTerm" },
    { key: "browser", value: "Firefox" },
    { key: "window-manager", value: "Aerospace" },
    { key: "font", value: "Berkeley Mono" },
    { key: "theme", value: "Tokyo Night" },
    { key: "multiplexer", value: "Zellij" },
    { key: "version-manager", value: "mise" },
    { key: "ai-tool", value: "Claude Code" },
  ],
  extras: [],
  updated_at: "2026-06-28T00:00:00.000Z",
};

export const SAMPLE_DIFF = diff(OCTOCAT, HUBOT);

export const DETECTED = [
  "OS",
  "Shell",
  "Prompt",
  "Terminal",
  "Editor",
  "Multiplexer",
  "Version manager",
  "Window manager",
  "Browser",
  "AI tool",
] as const;

export const LANDING_JSON_LD = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "ymmv",
  url: "https://ymmv.fyi",
  applicationCategory: "DeveloperApplication",
  operatingSystem: "macOS, Linux, Windows",
  description:
    "Terminal-native developer tool-stack profiles. Publish from the CLI, get a page at ymmv.fyi/you, diff against anyone.",
});

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const line = (t: number, body: string) => `<span class="tl" style="--t:${t}ms">${body}</span>`;
const dim = (t: string) => `<span class="t-dim">${esc(t)}</span>`;
const CLI_CMD = "npx ymmv-cli@latest";

export const TERMINAL_TRANSCRIPT = [
  line(
    0,
    `<span class="t-p">$ </span><span class="type" style="--n:${CLI_CMD.length}">${CLI_CMD}</span>`,
  ),
  line(1000, ""),
  line(1150, `${dim("  Editor    ")}Neovim`),
  line(1250, `${dim("  Shell     ")}fish`),
  line(1350, `${dim("  Terminal  ")}Ghostty`),
  line(1450, dim("  …")),
  line(1500, ""),
  line(1900, `${dim("  Publish to ymmv.fyi/octocat? [Y/n/e=edit]")} y`),
  line(2400, ""),
  line(2600, `  Published octocat → <span class="t-link">ymmv.fyi/octocat</span>`),
].join("");
