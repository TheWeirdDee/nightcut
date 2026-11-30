/**
 * Nightcut workspace (single page, no framework, no remote assets).
 *
 * Every number and status shown here comes from the API, which reads SQLite.
 * There are no placeholder jobs, invented logs or simulated connector results:
 * when a call has not run, the screen says so.
 */

const root = document.getElementById("root");

const state = {
  session: null,
  /** The one open event stream and the events it has delivered. */
  stream: null,
  refreshTimer: null,
  /** Path of the last view drawn, so a refresh does not move the page. */
  drawnPath: null,
  renderSequence: 0,
};

// ---------------------------------------------------------------- DOM helpers

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "value") node.value = value;
    else if (key === "checked" || key === "selected" || key === "disabled" || key === "multiple") node[key] = Boolean(value);
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
};

const clear = (node) => {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
};

const badge = (text, tone = "neutral") =>
  el("span", { class: `badge ${tone}` }, el("span", { class: "dot" }), document.createTextNode(text));

const stateTone = (value) => {
  if (["DELIVERED", "PASS", "VERIFIED", "SUCCEEDED", "COMPLETE"].includes(value)) return "success";
  if (["FAILED", "FAIL", "CANCELLED", "REJECTED"].includes(value)) return "error";
  if (["NEEDS_INPUT", "UNCERTAIN", "WARN", "HUMAN_CONFIRMED", "SIMULATED", "SIMULATED MATCH", "UNAVAILABLE", "PAUSED", "PAUSING"].includes(value)) return "warning";
  if (value === "VERIFIED") return "success";
  if (["RENDERING", "VERIFYING", "REPAIRING", "ASSEMBLING", "FINAL_VERIFYING", "PREPARING", "QUEUED", "BACKING_UP"].includes(value)) return "accent";
  return "neutral";
};

const humanState = (value) =>
  ({
    QUEUED: "Queued",
    PREPARING: "Preparing",
    RENDERING: "Rendering",
    VERIFYING: "Verifying",
    REPAIRING: "Repairing",
    ASSEMBLING: "Assembling",
    FINAL_VERIFYING: "Final verification",
    BACKING_UP: "Backing up",
    PAUSING: "Pausing",
    PAUSED: "Paused",
    NEEDS_INPUT: "Needs input",
    CANCELLING: "Cancelling",
    CANCELLED: "Cancelled",
    FAILED: "Failed",
    DELIVERED: "Delivered",
  })[value] ?? value;

const STATE_COPY = {
  QUEUED: "Production queued.",
  PREPARING: "Inspecting the project and preparing scene renders.",
  RENDERING: "Rendering scenes on the Sprite.",
  VERIFYING: "Checking rendered media and spoken narration.",
  REPAIRING: "Repairing the flagged scene. Verified scenes are kept.",
  ASSEMBLING: "Joining verified scenes into your final export.",
  FINAL_VERIFYING: "Checking the assembled video and captions.",
  BACKING_UP: "Saving the delivery and recovery manifest.",
  PAUSING: "Pausing safely. Completed work will be kept.",
  PAUSED: "Production paused. Resume when you are ready.",
  NEEDS_INPUT: "Nightcut needs your input.",
  CANCELLING: "Stopping production processes.",
  CANCELLED: "Production cancelled. Verified work was preserved.",
  FAILED: "Production stopped. Verified work was preserved.",
  DELIVERED: "Your video is ready. All required checks passed.",
};

const fmtBytes = (bytes) => {
  if (bytes === null || bytes === undefined) return "unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
};

const fmtTime = (iso) => {
  if (!iso) return "not yet";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

const fmtRelative = (iso) => {
  if (!iso) return "not yet";
  const delta = Date.now() - new Date(iso).getTime();
  if (delta < 60_000) return "just now";
  if (delta < 3_600_000) return `${Math.round(delta / 60_000)} min ago`;
  if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)} h ago`;
  return `${Math.round(delta / 86_400_000)} d ago`;
};

const fmtFrames = (frames, fps) => {
  if (typeof frames !== "number") return "unknown";
  return `${frames} frames (${(frames / (fps || 30)).toFixed(2)} s)`;
};

const short = (hash, length = 12) => (hash ? `${hash.slice(0, length)}…` : "none");

// ---------------------------------------------------------------------- API

class ApiError extends Error {
  constructor(error, status) {
    super(error?.message ?? `HTTP ${status}`);
    this.code = error?.code ?? "INTERNAL";
    this.action = error?.action ?? null;
    this.fieldErrors = error?.fieldErrors ?? [];
    this.status = status;
  }
}

const api = async (path, options = {}) => {
  const headers = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  if (options.method && options.method !== "GET" && state.session?.csrfToken) {
    headers["x-csrf-token"] = state.session.csrfToken;
  }
  if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
  const response = await fetch(path, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: "same-origin",
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // A proxy error page is not JSON; report the status instead of a parse error.
    throw new ApiError({ message: `The server returned an unreadable response (HTTP ${response.status}).` }, response.status);
  }
  if (!response.ok) throw new ApiError(parsed?.error, response.status);
  return parsed?.data ?? parsed;
};

const errorPanel = (error) => {
  const panel = el(
    "div",
    { class: "alert error", role: "alert" },
    el("strong", { text: error.code ? `${error.code}: ${error.message}` : error.message }),
    error.action ? el("p", { text: error.action }) : null,
  );
  if (error.fieldErrors?.length) {
    panel.append(
      el(
        "ul",
        { class: "small" },
        error.fieldErrors.slice(0, 12).map((issue) => el("li", { text: `${issue.path}: ${issue.message}` })),
      ),
    );
  }
  return panel;
};

const formError = (node, error) => {
  clear(node);
  node.append(errorPanel(error));
};

// -------------------------------------------------------------------- router

const navigate = (path, options = {}) => {
  if (path === location.pathname + location.hash) return;
  history[options.replace ? "replaceState" : "pushState"]({}, "", path);
  void render();
};

document.addEventListener("click", (event) => {
  // Let the browser handle new-tab and download gestures.
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const anchor = event.target.closest("a");
  if (!anchor) return;
  if (anchor.target === "_blank" || anchor.hasAttribute("download")) return;
  const href = anchor.getAttribute("href");
  // API links are files served by the server, not screens of this app.
  if (!href || !href.startsWith("/") || href.startsWith("//") || href.startsWith("/api/")) return;
  event.preventDefault();
  navigate(href);
});

window.addEventListener("popstate", () => void render());

const sessionCache = { value: null, at: 0 };
const loadSession = async (force = false) => {
  if (!force && sessionCache.value && Date.now() - sessionCache.at < 5_000) return sessionCache.value;
  const session = await api("/api/v1/auth/session");
  sessionCache.value = session;
  sessionCache.at = Date.now();
  state.session = session;
  return session;
};

// ------------------------------------------------------------------ layouts

const SIMULATED_SHORT = "No speech recognition or model runs. Narration results come from a fixture and do not verify the audio. Rendering, media checks and delivery are real.";

/** Shown wherever a simulation could otherwise be mistaken for a provider result. */
const simulatedBanner = (title = "Simulated provider mode") =>
  el("div", { class: "alert warning simulated-banner", role: "note" }, el("strong", { text: title }), el("p", { text: SIMULATED_SHORT }));

const navItems = () => [
  { href: "/app", label: "Overview" },
  { href: "/app/projects", label: "Projects" },
  { href: "/app/productions", label: "Productions" },
  { href: "/app/deliveries", label: "Deliveries" },
  { href: "/app/settings/profile", label: "Settings" },
  { href: "/docs", label: "Help" },
];

const shell = (activeHref, title, content) => {
  const sidebar = el(
    "aside",
    { class: "sidebar", id: "sidebar", "aria-label": "Workspace" },
    el("a", { class: "brand", href: "/app" }, el("span", { class: "brand-mark", "aria-hidden": "true" }), "Nightcut"),
    el(
      "nav",
      { class: "nav", "aria-label": "Main" },
      navItems().map((item) =>
        el(
          "a",
          { href: item.href, "aria-current": item.href === activeHref ? "page" : null },
          item.label,
        ),
      ),
    ),
    el(
      "div",
      { class: "sidebar-foot" },
      el("span", { text: state.session?.login ? `Signed in as ${state.session.login}` : "Workspace" }),
      el(
        "button",
        {
          class: "small ghost",
          onclick: async () => {
            await api("/api/v1/auth/logout", { method: "POST" });
            sessionCache.value = null;
            navigate("/sign-in");
          },
        },
        "Sign out",
      ),
      el("a", { class: "small", href: "/status" }, "Service status"),
      el("a", { class: "small", href: "/privacy" }, "Privacy"),
    ),
  );

  const topbar = el(
    "header",
    { class: "topbar" },
    el(
      "button",
      {
        class: "ghost small mobile-drawer-toggle",
        "aria-controls": "sidebar",
        onclick: () => document.getElementById("sidebar")?.classList.toggle("open"),
      },
      "Menu",
    ),
    el("span", { class: "topbar-title", text: title }),
    el("div", { class: "topbar-right" }, el("a", { class: "small", href: "/app/settings/connections" }, "Connections")),
  );

  const banner =
    state.session?.providerMode === "simulated" ? el("div", { class: "mode-strip" }, simulatedBanner()) : null;
  return el("div", { class: "shell" }, sidebar, el("main", { class: "main", id: "main" }, topbar, banner, content));
};

const REPOSITORY_URL = "https://github.com/TheWeirdDee/nightcut";

const publicLayout = (content, { landingPage = false } = {}) =>
  el(
    "main",
    { class: landingPage ? "public lp-page" : "public", id: "main" },
    el(
      "nav",
      { class: "public-nav", "aria-label": "Main" },
      el("a", { class: "brand", href: "/" }, el("span", { class: "brand-mark", "aria-hidden": "true" }), "Nightcut"),
      el(
        "div",
        { class: "links" },
        el("a", { href: "/#how" }, "How it works"),
        el("a", { href: "/#checks" }, "What it checks"),
        el("a", { href: "/demo" }, "Sample runs"),
        el("a", { href: "/docs" }, "Docs"),
        el("a", { class: "button primary", href: "/app" }, "Open the workspace"),
      ),
    ),
    state.session?.providerMode === "simulated"
      ? el(
          "p",
          { class: "public-notice" },
          el("strong", { text: "Demo mode. " }),
          "Speech and model checks are simulated on this deployment. Rendering, media checks and delivery are real.",
        )
      : null,
    content,
    el(
      "footer",
      { class: "footer" },
      el("span", { class: "footer-note", text: "Nightcut renders, checks and delivers your Remotion videos on your own Fly.io Sprite." }),
      el("a", { href: "/docs" }, "Docs"),
      el("a", { href: "/demo" }, "Sample runs"),
      el("a", { href: "/status" }, "Status"),
      el("a", { href: "/privacy" }, "Privacy"),
      el("a", { href: REPOSITORY_URL, rel: "noopener" }, "Source code"),
    ),
  );

const pageHead = (title, subtitle, actions = []) =>
  el(
    "div",
    { class: "page-head" },
    el("div", {}, el("h1", { text: title }), subtitle ? el("p", { class: "sub", text: subtitle }) : null),
    actions.length ? el("div", { class: "actions" }, actions) : null,
  );

const panel = (title, ...children) =>
  el("section", { class: "panel" }, title ? el("div", { class: "panel-head" }, el("h2", { text: title })) : null, ...children);

const empty = (title, body) => el("div", { class: "empty" }, el("h3", { text: title }), el("p", { text: body }));

// ------------------------------------------------------------------- landing

const NIGHT_LOG = [
  ["23:04", "You approve the brief and close your laptop.", ""],
  ["23:31", "Scenes 1 to 3 are rendered, checked and saved.", ""],
  ["01:12", "The render process crashes in scene 4. Scenes 1 to 3 are kept.", "is-crash"],
  ["01:13", "A fresh worker picks up at scene 4. Nothing finished is redone.", ""],
  ["03:40", "Scene 6 has the wrong voice take. Nightcut swaps in the take you approved.", "is-fix"],
  ["06:41", "The export passes every check. Your MP4, captions and report are ready.", "is-done"],
];

const nightTimeline = () =>
  el(
    "figure",
    { class: "night", "aria-labelledby": "night-title" },
    el("div", { class: "night-head" }, el("h3", { id: "night-title", text: "One night with Nightcut" }), el("span", { text: "8 scenes, 11 minutes" })),
    el(
      "div",
      { class: "night-track", role: "img", "aria-label": "Eight scenes rendered in order. A crash during scene 4 and a re-render of scene 6." },
      Array.from({ length: 8 }, (_, index) => el("span", { class: index === 5 ? "clip redo" : "clip" })),
      el("span", { class: "crash" }),
    ),
    el("div", { class: "night-scale", "aria-hidden": "true" }, el("span", { text: "23:00" }), el("span", { text: "02:00" }), el("span", { text: "05:00" }), el("span", { text: "07:00" })),
    el(
      "ol",
      { class: "night-log" },
      NIGHT_LOG.map(([time, text, tone]) => el("li", {}, el("time", { text: time }), el("span", { class: tone, text }))),
    ),
  );

const landing = async () => {
  const content = el(
    "div",
    { class: "lp" },
    el(
      "section",
      { class: "lp-hero" },
      el(
        "div",
        {},
        el("h1", { text: "Render overnight. Wake up to a video that's been checked." }),
        el("p", {
          class: "lp-intro",
          text:
            "Nightcut is a video agent that runs on your own Fly.io Sprite. Give it a Remotion project and the script you approved. It renders every scene, recovers when a render crashes, catches narration that doesn't match your script, and hands you the MP4, captions and a report.",
        }),
        el(
          "div",
          { class: "lp-actions" },
          el("a", { class: "button primary", href: "/app" }, "Open the workspace"),
          el("a", { class: "button", href: "#how" }, "See how it works"),
        ),
        el("p", { class: "lp-fit", text: "Made for creators who build videos in Remotion with recorded narration." }),
      ),
      el("div", {}, nightTimeline(), el("p", { class: "night-note", text: "An illustration of a typical night. The sample runs below are real." })),
    ),
    el(
      "section",
      { "aria-labelledby": "problem-title" },
      el("h2", { id: "problem-title", text: "Long renders go wrong when nobody is watching." }),
      el("p", { class: "lp-intro", text: "You start the render, walk away, and the morning decides whether you lost the night. Nightcut is built for the three ways that usually goes wrong." }),
      el(
        "div",
        { class: "lp-problems" },
        el("div", {}, el("p", { class: "bad", text: "The render crashes at scene 7 of 12." }), el("p", { class: "good", text: "Every finished scene is saved on its own. A new worker continues from scene 7, not from the start." })),
        el("div", {}, el("p", { class: "bad", text: "The video plays, but the voiceover is the wrong take." }), el("p", { class: "good", text: "Nightcut compares what each scene actually says with your approved script, word by word." })),
        el("div", {}, el("p", { class: "bad", text: "You find out in the morning and start over." }), el("p", { class: "good", text: "Nightcut fixes what you allowed it to fix, re-renders only that scene, and asks you about anything else." })),
      ),
    ),
    el(
      "section",
      { id: "how", "aria-labelledby": "how-title" },
      el("h2", { id: "how-title", text: "How it works" }),
      el(
        "ol",
        { class: "lp-steps" },
        el("li", {}, el("h3", { text: "Hand it the project" }), el("p", { text: "Pick a Remotion project, the script you approved and the voice takes you're happy with. Set a render budget and start." })),
        el("li", {}, el("h3", { text: "It renders scene by scene" }), el("p", { text: "Each scene is rendered and saved separately on your Sprite. Close the tab. A crash costs one scene, not the night." })),
        el("li", {}, el("h3", { text: "It checks picture and sound" }), el("p", { text: "Every frame is counted and decoded. Every spoken line is turned into text and compared with your script." })),
        el("li", {}, el("h3", { text: "You download the result" }), el("p", { text: "The MP4, SRT and VTT captions and a report of every check, as separate files or one ZIP." })),
      ),
    ),
    el(
      "section",
      { id: "checks", "aria-labelledby": "checks-title" },
      el("h2", { id: "checks-title", text: "It checks the work and stays inside your rules." }),
      el(
        "div",
        { class: "lp-rules" },
        el(
          "div",
          {},
          el("h3", { text: "What Nightcut checks" }),
          el(
            "ul",
            {},
            el("li", { text: "Every frame you planned is in the export, with none missing or doubled." }),
            el("li", { text: "The whole file decodes cleanly, picture and audio." }),
            el("li", { text: "Each scene's narration matches the approved line." }),
            el("li", { text: "Captions come from the audio of the final file." }),
            el("li", { text: "Silence and loudness are flagged for you to look at." }),
          ),
        ),
        el(
          "div",
          {},
          el("h3", { text: "What it will never do" }),
          el(
            "ul",
            {},
            el("li", { text: "Use a voice take you didn't approve." }),
            el("li", { text: "Write new narration or change your script to make a check pass." }),
            el("li", { text: "Run commands an AI model suggests. Fixes come from a short, fixed list." }),
            el("li", { text: "Go past the render budget you set." }),
            el("li", { text: "Call a check passed when it didn't run." }),
          ),
        ),
      ),
    ),
    el(
      "section",
      { "aria-labelledby": "shots-title" },
      el("h2", { id: "shots-title", text: "What you see in the workspace" }),
      el(
        "div",
        { class: "lp-shots" },
        el(
          "figure",
          {},
          el("img", { src: "/img/review-wrong-take.webp", width: "1400", height: "549", loading: "lazy", alt: "Review screen. The approved line and what the take actually said, side by side, with the approved replacement take selected." }),
          el("figcaption", {}, el("h3", { text: "A wrong take stops the line" }), el("p", { text: "Scene 2 said something other than the approved script. Nightcut shows both lines and offers only the takes you approved." })),
        ),
        el(
          "figure",
          {},
          el("img", { src: "/img/delivery-ready.webp", width: "1400", height: "669", loading: "lazy", alt: "Delivery screen with the video player, captions, file details and download buttons." }),
          el("figcaption", {}, el("h3", { text: "Then the finished export" }), el("p", { text: "After the swap only scene 2 was rendered again. The export passed its checks and is ready to play or download." })),
        ),
      ),
      el("p", { class: "lp-shots-note", text: "Screens from the bundled sample project, recorded in demo mode." }),
    ),
    el(
      "section",
      { "aria-labelledby": "stack-title" },
      el("h2", { id: "stack-title", text: "Runs on your own Sprite" }),
      el("p", { class: "lp-intro", text: "Nightcut lives on a Fly.io Sprite you control, so it keeps working after you close the browser." }),
      el(
        "div",
        { class: "lp-stack" },
        el("div", {}, el("h3", { text: "Fly.io Sprites" }), el("p", { text: "Hosts the app and the worker, keeps the machine awake while a job runs and restarts the worker if it stops." })),
        el("div", {}, el("h3", { text: "Remotion" }), el("p", { text: "Renders your composition one scene range at a time." })),
        el("div", {}, el("h3", { text: "AssemblyAI" }), el("p", { text: "Turns each scene's rendered audio into text to check against the script." })),
        el("div", {}, el("h3", { text: "Ollama" }), el("p", { text: "Chooses a fix from your approved options when a scene fails." })),
        el("div", {}, el("h3", { text: "FFmpeg" }), el("p", { text: "Joins the scenes into one export and inspects every frame." })),
      ),
      el("p", { class: "lp-limits", text: "Nightcut handles the overnight work. The creative calls stay with you: it won't write narration, edit your script or choose a take you didn't approve." }),
    ),
    el(
      "section",
      { class: "lp-final", "aria-labelledby": "final-title" },
      el("h2", { id: "final-title", text: "Hand off tonight's render." }),
      el("p", { class: "lp-intro", text: "Open the workspace, start the bundled sample and watch Nightcut catch a wrong take and fix it." }),
      el("div", { class: "lp-actions" }, el("a", { class: "button primary", href: "/app" }, "Open the workspace"), el("a", { class: "button", href: "/docs" }, "Read the setup guide")),
    ),
  );
  return publicLayout(content, { landingPage: true });
};

// -------------------------------------------------------------------- sign in

const signIn = async () => {
  const message = el("div", {});
  const login = el("input", { id: "login", name: "login", autocomplete: "username", required: true });
  const password = el("input", { id: "password", name: "password", type: "password", autocomplete: "current-password", required: true });
  const submit = el("button", { class: "primary", type: "submit" }, "Sign in");

  const form = el(
    "form",
    {
      onsubmit: async (event) => {
        event.preventDefault();
        clear(message);
        submit.disabled = true;
        submit.textContent = "Signing in…";
        try {
          const session = await api("/api/v1/auth/login", { method: "POST", body: { login: login.value, password: password.value } });
          sessionCache.value = session;
          sessionCache.at = Date.now();
          state.session = session;
          navigate("/app");
        } catch (error) {
          formError(message, error);
          submit.disabled = false;
          submit.textContent = "Sign in";
        }
      },
    },
    el("div", { class: "field" }, el("label", { for: "login", text: "Login" }), login),
    el("div", { class: "field" }, el("label", { for: "password", text: "Password" }), password),
    message,
    submit,
  );

  return publicLayout(
    el(
      "div",
      { class: "auth-wrap" },
      el(
        "div",
        { class: "auth-card panel" },
        el("h1", { style: "font-size:24px;margin-bottom:6px", text: "Sign in to Nightcut" }),
        el("p", { class: "muted small", text: "Owner access only. There is no public registration." }),
        form,
        state.session?.ownerConfigured === false
          ? el("p", { class: "small muted", style: "margin-top:14px", text: "No owner account exists yet. Run the owner bootstrap command from the setup docs." })
          : null,
        el("p", { class: "small", style: "margin-top:14px" }, el("a", { href: "/docs#owner" }, "How owner setup works")),
      ),
    ),
  );
};

// ------------------------------------------------------------------- overview

const statusBadge = (job) => badge(humanState(job.state), stateTone(job.state));

const jobRow = (job) =>
  el(
    "tr",
    {},
    el("td", {}, el("a", { href: `/app/productions/${job.id}` }, job.projectName), el("div", { class: "mono-line", text: job.id })),
    el("td", {}, statusBadge(job)),
    el("td", { class: "small muted", text: fmtRelative(job.updatedAt) }),
    el("td", { class: "small muted", text: job.failure?.code ?? "none" }),
  );

const workerLine = (worker) => {
  if (!worker) return el("p", { class: "small muted", text: "Worker heartbeat not found. The worker process is not running." });
  return el(
    "p",
    { class: "small muted" },
    `Worker heartbeat ${fmtRelative(worker.at)}. `,
    worker.stale ? el("strong", { text: "The worker looks stale. Saved progress is still readable." }) : "Worker is running.",
  );
};

const overview = async () => {
  const [data, connections] = await Promise.all([api("/api/v1/overview"), api("/api/v1/connections")]);
  const registerSample = el(
    "button",
    {
      class: "primary",
      onclick: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        button.textContent = "Registering…";
        try {
          const result = await api("/api/v1/projects/sample", { method: "POST" });
          navigate(`/app/projects/${result.projectId}`);
        } catch (error) {
          button.disabled = false;
          button.textContent = "Register sample project";
          button.after(errorPanel(error));
        }
      },
    },
    "Register sample project",
  );

  const body = el(
    "div",
    { class: "content" },
    pageHead("Overview", "Real state from the production database on this Sprite.", [el("a", { class: "button", href: "/app/projects" }, "Projects")]),
    el(
      "dl",
      { class: "stats" },
      el("div", { class: "stat" }, el("dt", { text: "Active productions" }), el("dd", { text: data.activeCount })),
      el("div", { class: "stat" }, el("dt", { text: "Waiting for you" }), el("dd", { text: data.waitingDecisions })),
      el("div", { class: "stat" }, el("dt", { text: "Deliveries" }), el("dd", { text: data.deliveryCount })),
      el("div", { class: "stat" }, el("dt", { text: "Projects" }), el("dd", { text: data.projects })),
      el(
        "div",
        { class: "stat" },
        el("dt", { text: "Transcribed" }),
        el("dd", { text: data.usage.transcribed_seconds ? `${data.usage.transcribed_seconds} s` : "0 s" }),
      ),
    ),
    el("div", { style: "height:14px" }),
    panel(
      "Runtime",
      workerLine(data.worker),
      el(
        "div",
        { class: "row small muted" },
        el("span", { text: `Ollama: ${connections.connectors.ollama.status.transport}` }),
        el("span", { text: `AssemblyAI: ${connections.connectors.assemblyai.status.transport}` }),
        el("a", { href: "/app/settings/connections" }, "Connection details"),
      ),
    ),
    panel(
      "Active productions",
      data.activeJobs.length
        ? el("div", { class: "table-wrap" }, el("table", {}, el("thead", {}, el("tr", {}, el("th", { text: "Production" }), el("th", { text: "State" }), el("th", { text: "Updated" }), el("th", { text: "Failure" }))), el("tbody", {}, data.activeJobs.map(jobRow))))
        : el(
            "div",
            { class: "empty" },
            el("h3", { text: "No productions yet. Import a project to start your first render." }),
            el("p", { text: "Register the bundled sample, open it, and start a production. It renders three scenes and checks the narration." }),
            registerSample,
          ),
    ),
    panel(
      "Recent deliveries",
      data.recentDeliveries.length
        ? el(
            "div",
            { class: "table-wrap" },
            el(
              "table",
              {},
              el("thead", {}, el("tr", {}, el("th", { text: "Delivery" }), el("th", { text: "Verified" }), el("th", { text: "Size" }))),
              el(
                "tbody",
                {},
                data.recentDeliveries.map((delivery) =>
                  el(
                    "tr",
                    {},
                    el("td", {}, el("a", { href: `/app/deliveries/${delivery.id}` }, delivery.id)),
                    el("td", { class: "small muted", text: fmtTime(delivery.verifiedAt) }),
                    el("td", { class: "small muted", text: fmtBytes(delivery.bytes) }),
                  ),
                ),
              ),
            ),
          )
        : empty("No finished exports yet.", "A delivery appears here after every required check passes and the delivery is committed."),
    ),
  );
  return shell("/app", "Overview", body);
};

// ------------------------------------------------------------------- projects

const importPanel = () => {
  const textarea = el("textarea", {
    placeholder: 'Paste a project manifest v1 JSON document. Asset hashes are verified against files on the Sprite.',
    spellcheck: "false",
  });
  const name = el("input", { placeholder: "Project name" });
  const feedback = el("div", {});
  const submit = el("button", { class: "primary", type: "submit" }, "Validate and import");

  return panel(
    "Import a project",
    el("p", { class: "small muted", text: "Imports are limited to a manifest for the reviewed renderer source: same composition, frame rate and size, using only its bundled takes. There is no media upload." }),
    el(
      "form",
      {
        onsubmit: async (event) => {
          event.preventDefault();
          clear(feedback);
          submit.disabled = true;
          submit.textContent = "Checking project files…";
          try {
            const manifest = JSON.parse(textarea.value);
            const result = await api("/api/v1/projects", {
              method: "POST",
              body: { name: name.value || manifest.name || "Imported project", manifest },
            });
            navigate(`/app/projects/${result.projectId}`);
          } catch (error) {
            formError(feedback, error);
            submit.disabled = false;
            submit.textContent = "Validate and import";
          }
        },
      },
      el("div", { class: "field" }, el("label", { text: "Project name" }), name),
      el("div", { class: "field" }, el("label", { text: "Manifest JSON" }), textarea),
      feedback,
      submit,
    ),
  );
};

const projectCard = (project) =>
  panel(
    null,
    el("h3", {}, el("a", { href: `/app/projects/${project.id}` }, project.name)),
    el("p", { class: "small muted", text: `${project.composition_id} · ${project.versions} revision(s) · source ${project.registered_source_id}` }),
    el("p", { class: "mono-line", text: `manifest ${short(project.latest_hash)}` }),
    el("p", { class: "small muted", text: `Registered ${fmtTime(project.created_at)}` }),
  );

const projects = async () => {
  const data = await api("/api/v1/projects");
  const search = el("input", { id: "pj-search", type: "search", placeholder: "Search by name or composition" });
  const sort = el("select", { id: "pj-sort" }, [el("option", { value: "newest" }, "Newest first"), el("option", { value: "name" }, "Name A to Z")]);
  const results = el("div", { "aria-live": "polite" });
  const draw = () => {
    const needle = search.value.trim().toLowerCase();
    const shown = data.projects
      .filter((project) => !needle || `${project.name} ${project.composition_id}`.toLowerCase().includes(needle))
      .sort((a, b) => (sort.value === "name" ? a.name.localeCompare(b.name) : b.created_at.localeCompare(a.created_at)));
    results.replaceChildren(
      shown.length ? el("div", { class: "grid cols-2" }, shown.map(projectCard)) : empty("No projects match your search.", "Try a shorter search."),
    );
  };
  search.addEventListener("input", draw);
  sort.addEventListener("change", draw);
  draw();

  const body = el(
    "div",
    { class: "content" },
    pageHead("Projects", "Validated manifests and their revisions.", [el("a", { class: "button", href: "/app/productions" }, "Productions")]),
    data.projects.length
      ? [
          el(
            "div",
            { class: "row filters", role: "search" },
            el("label", { class: "sr-only", for: "pj-search", text: "Search projects" }),
            search,
            el("label", { class: "sr-only", for: "pj-sort", text: "Sort projects" }),
            sort,
          ),
          results,
        ]
      : empty("No projects imported.", "Register the sample project to get a working production in one step."),
    el("div", { style: "height:14px" }),
    importPanel(),
  );
  return shell("/app/projects", "Projects", body);
};

const projectDetail = async (id) => {
  const data = await api(`/api/v1/projects/${id}`);
  const manifest = data.manifest;
  const latestVersionId = data.project.versions[0]?.id;
  const note = el("div", {});
  const startButton = latestVersionId
    ? el("a", { class: "button primary", href: `/app/projects/${id}/productions/new` }, "New production")
    : el("button", { class: "primary", disabled: true }, "New production");
  const deleteButton = el(
    "button",
    {
      onclick: async (event) => {
        const button = event.currentTarget;
        const typed = prompt(`Permanently delete ${data.project.name} and all ${data.productionCount} of its productions? This removes Nightcut's copies and requests provider cleanup. Type DELETE to confirm.`);
        if (typed !== "DELETE") return;
        button.disabled = true;
        clear(note);
        try {
          const result = await api(`/api/v1/projects/${id}`, { method: "DELETE", body: { confirm: "DELETE" } });
          if (result.unresolvedProviderTranscripts.length) {
            alert(`Deleted from Nightcut. The provider did not confirm deletion of: ${result.unresolvedProviderTranscripts.join(", ")}`);
          }
          navigate("/app/projects");
        } catch (error) {
          formError(note, error);
          button.disabled = false;
        }
      },
    },
    "Delete project",
  );

  const body = el(
    "div",
    { class: "content" },
    pageHead(data.project.name, `${manifest?.compositionId ?? data.project.composition_id} · source ${data.project.registered_source_id}`, [
      el("a", { class: "button", href: "/app/projects" }, "All projects"),
      deleteButton,
      startButton,
    ]),
    note,
    manifest
      ? el(
          "div",
          { class: "grid cols-2" },
          panel(
            "Composition",
            el(
              "dl",
              { class: "kv" },
              el("dt", { text: "Resolution" }),
              el("dd", { text: `${manifest.width} × ${manifest.height}` }),
              el("dt", { text: "Frame rate" }),
              el("dd", { text: `${manifest.fps} fps` }),
              el("dt", { text: "Duration" }),
              el("dd", { text: fmtFrames(manifest.durationFrames, manifest.fps) }),
              el("dt", { text: "Language" }),
              el("dd", { text: manifest.language }),
              el("dt", { text: "Manifest hash" }),
              el("dd", { class: "mono-line", text: data.project.versions[0]?.manifest_hash }),
            ),
          ),
          panel(
            "Assets",
            el(
              "div",
              { class: "table-wrap" },
              el(
                "table",
                {},
                el("thead", {}, el("tr", {}, el("th", { text: "ID" }), el("th", { text: "Kind" }), el("th", { text: "Bytes" }), el("th", { text: "SHA-256" }))),
                el(
                  "tbody",
                  {},
                  data.assets.map((asset) =>
                    el(
                      "tr",
                      {},
                      el("td", { text: asset.asset_id }),
                      el("td", { class: "small muted", text: asset.kind }),
                      el("td", { class: "small muted", text: String(asset.bytes) }),
                      el("td", { class: "mono-line", text: short(asset.sha256) }),
                    ),
                  ),
                ),
              ),
            ),
          ),
        )
      : empty("No validated revision yet.", "Import a manifest to create one."),
    manifest ? scenePlanPanel(manifest) : null,
    panel(
      "Productions",
      data.jobs.length
        ? el("div", { class: "table-wrap" }, el("table", {}, el("thead", {}, el("tr", {}, el("th", { text: "Production" }), el("th", { text: "State" }), el("th", { text: "Updated" }), el("th", { text: "Failure" }))), el("tbody", {}, data.jobs.map(jobRow))))
        : empty("No productions for this project.", "Start one with New production above."),
    ),
  );
  return shell("/app/projects", "Project", body);
};

const fmtSeconds = (seconds) => {
  if (seconds === null || seconds === undefined) return "unknown";
  if (seconds < 90) return `${Math.round(seconds)} s`;
  return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
};

const labelled = (id, label, control, hint) =>
  el("div", { class: "field" }, el("label", { for: id, text: label }), control, hint ? el("div", { class: "field-hint", id: `${id}-hint`, text: hint }) : null);

const preflightView = (data) =>
  el(
    "div",
    {},
    data.blockers.length
      ? el("div", { class: "alert error", role: "alert" }, el("strong", { text: "Cannot start:" }), el("ul", {}, data.blockers.map((reason) => el("li", { text: reason }))))
      : el("div", { class: "alert success" }, el("strong", { text: "Ready for production." })),
    el(
      "dl",
      { class: "kv" },
      el("dt", { text: "Scenes" }),
      el("dd", { text: `${data.scenes} (${data.narratedScenes} narrated)` }),
      el("dt", { text: "Render chunks" }),
      el("dd", { text: String(data.chunks) }),
      el("dt", { text: "Frames" }),
      el("dd", { text: `${data.frames} · ${data.durationSeconds.toFixed(2)} s` }),
      el("dt", { text: "Render time" }),
      el("dd", { text: data.render.estimatedSeconds === null ? "No estimate yet" : `about ${fmtSeconds(data.render.estimatedSeconds)} (estimated)` }),
      el("dt", { text: "Audio sent for transcription" }),
      el("dd", { text: data.provider.mode === "simulated" ? "none (simulated)" : `about ${fmtSeconds(data.provider.speechSecondsUpperBound)} before repairs` }),
      el("dt", { text: "Model call cap" }),
      el("dd", { text: data.provider.mode === "simulated" ? "none (simulated)" : String(data.provider.modelCallCap) }),
      el("dt", { text: "Disk" }),
      el("dd", { text: `${fmtBytes(data.disk.usedBytes)} used of ${data.disk.limitBytes ? fmtBytes(data.disk.limitBytes) : "no limit"} · ${fmtBytes(data.disk.freeBytes)} free` }),
    ),
    el("p", { class: "small muted", style: "margin-top:10px", text: `${data.render.basis} ${data.provider.note}` }),
  );

const newProduction = async (id) => {
  const [data, budgets] = await Promise.all([api(`/api/v1/projects/${id}`), api("/api/v1/budgets")]);
  const versions = data.project.versions;
  const back = el("a", { class: "button", href: `/app/projects/${id}` }, "Back to project");
  if (!versions.length || !data.manifest) {
    return shell("/app/projects", "New production", el("div", { class: "content" }, pageHead("New production", data.project.name, [back]), empty("Select an approved script and a renderable composition.", "This project has no validated revision yet.")));
  }

  const simulated = state.session?.providerMode === "simulated";
  const maxMinutes = budgets.effective.maxJobMinutes;
  const version = el(
    "select",
    { id: "np-version" },
    versions.map((entry, index) => el("option", { value: entry.id }, `${index === 0 ? "Latest" : "Earlier"} · ${short(entry.manifest_hash)} · ${fmtTime(entry.created_at)}`)),
  );
  const swap = el("input", { id: "np-swap", type: "checkbox", checked: true, "aria-describedby": "np-swap-hint" });
  const budget = el("input", { id: "np-budget", type: "number", min: "0.25", max: String(maxMinutes), step: "0.25", value: String(maxMinutes), "aria-describedby": "np-budget-hint" });
  const consent = el("input", { id: "np-consent", type: "checkbox", required: true });
  const preflightBox = el("div", { "aria-live": "polite" });
  const feedback = el("div", {});
  const confirmBox = el("div", {});
  const review = el("button", { class: "primary", type: "submit" }, "Review brief");
  let preflight = null;
  let preflightRequest = 0;

  const loadPreflight = async () => {
    const request = (preflightRequest += 1);
    preflight = null;
    review.disabled = true;
    preflightBox.replaceChildren(el("p", { class: "small muted", text: "Checking available resources and connectors…" }));
    try {
      const result = await api(`/api/v1/projects/${id}/preflight?versionId=${encodeURIComponent(version.value)}`);
      if (request !== preflightRequest) return;
      preflight = result;
      preflightBox.replaceChildren(preflightView(preflight));
      review.disabled = preflight.blockers.length > 0;
    } catch (error) {
      if (request !== preflightRequest) return;
      preflightBox.replaceChildren(errorPanel(error));
    }
  };
  version.addEventListener("change", () => {
    clear(confirmBox);
    void loadPreflight();
  });

  const allowlist = data.manifest.scenes
    .filter((scene) => scene.narration)
    .map((scene) => `${scene.label}: ${scene.narration.approvedAssetIds.join(", ")}`)
    .join(" · ");

  const showConfirmation = (brief) => {
    const startButton = el("button", { class: "primary", type: "button" }, "Start production");
    const cancelButton = el("button", { type: "button", onclick: () => { clear(confirmBox); review.disabled = false; } }, "Back");
    const note = el("div", {});
    startButton.addEventListener("click", async () => {
      startButton.disabled = true;
      startButton.textContent = "Starting…";
      try {
        const job = await api("/api/v1/jobs", {
          method: "POST",
          body: { briefId: brief.briefId, briefHash: brief.hash, consentConfirmed: true },
          idempotencyKey: crypto.randomUUID(),
        });
        navigate(`/app/productions/${job.jobId}`);
      } catch (error) {
        formError(note, error);
        startButton.disabled = false;
        startButton.textContent = "Start production";
      }
    });
    const policy = brief.snapshot.policy;
    confirmBox.replaceChildren(
      panel(
        "Start production?",
        el("p", { class: "small muted", text: "These settings are frozen into the brief. Later profile or budget changes do not affect this production." }),
        el(
          "dl",
          { class: "kv" },
          el("dt", { text: "Brief hash" }),
          el("dd", { class: "mono-line", text: brief.hash }),
          el("dt", { text: "Output" }),
          el("dd", { text: `${brief.snapshot.outputProfile.width} × ${brief.snapshot.outputProfile.height} @ ${brief.snapshot.outputProfile.fps} fps, H.264 + AAC` }),
          el("dt", { text: "Approved take swaps" }),
          el("dd", { text: policy.allowApprovedTakeSwap ? "allowed" : "not allowed: a wrong take stops for your review" }),
          el("dt", { text: "Render budget (hard cap)" }),
          el("dd", { text: `${policy.maxRenderMinutes} min` }),
          el("dt", { text: "Retries" }),
          el("dd", { text: `${policy.maxAttemptsPerChunk} attempts per chunk, ${policy.maxRepairCycles} repair cycles` }),
          el("dt", { text: "Estimate" }),
          el("dd", { text: preflight?.render.estimatedSeconds === null || !preflight ? "No estimate yet" : `about ${fmtSeconds(preflight.render.estimatedSeconds)} (estimated)` }),
          el("dt", { text: "Data sharing" }),
          el("dd", { text: brief.snapshot.consent.statement }),
        ),
        note,
        el("div", { class: "row", style: "margin-top:12px" }, startButton, cancelButton),
      ),
    );
    startButton.focus();
  };

  const form = el(
    "form",
    {
      onsubmit: async (event) => {
        event.preventDefault();
        clear(feedback);
        clear(confirmBox);
        const minutes = Number(budget.value);
        if (!Number.isFinite(minutes) || minutes < 0.25 || minutes > maxMinutes) {
          feedback.append(el("div", { class: "alert error", role: "alert" }, el("strong", { text: `The render budget must be between 0.25 and ${maxMinutes} minutes.` })));
          return;
        }
        review.disabled = true;
        review.textContent = "Freezing brief…";
        try {
          const brief = await api(`/api/v1/projects/${id}/briefs`, {
            method: "POST",
            body: { versionId: version.value, allowApprovedTakeSwap: swap.checked, consent: consent.checked, maxRenderMinutes: minutes },
          });
          showConfirmation(brief);
        } catch (error) {
          formError(feedback, error);
          review.disabled = false;
        } finally {
          review.textContent = "Review brief";
        }
      },
    },
    labelled("np-version", "Revision", version),
    el(
      "div",
      { class: "field" },
      el("label", { class: "inline-check", for: "np-swap" }, swap, "Allow Nightcut to swap in an approved replacement take"),
      el("div", { class: "field-hint", id: "np-swap-hint", text: allowlist ? `Replacement allowlist: ${allowlist}` : "This project has no narrated scenes." }),
    ),
    labelled("np-budget", "Render budget in minutes (hard cap)", budget, `The worker stops the production when rendering passes this. The service maximum is ${maxMinutes} min.`),
    el(
      "div",
      { class: "field" },
      el(
        "label",
        { class: "inline-check", for: "np-consent" },
        consent,
        simulated
          ? "I understand this production runs in simulated provider mode: nothing is sent to a provider and narration is not verified."
          : "I agree that rendered audio is sent to AssemblyAI and bounded, redacted diagnostics to the model provider.",
      ),
    ),
    feedback,
    review,
  );

  const body = el(
    "div",
    { class: "content" },
    pageHead("New production", `${data.project.name} · ${data.manifest.compositionId}`, [back]),
    el("div", { class: "grid cols-2" }, panel("Brief", form), panel("Preflight", preflightBox)),
    confirmBox,
    scenePlanPanel(data.manifest),
  );
  void loadPreflight();
  return shell("/app/projects", "New production", body);
};

const scenePlanPanel = (manifest) =>
  panel(
    "Scene plan",
    el(
      "div",
      { class: "scenes" },
      manifest.scenes.map((scene, index) =>
        el(
          "div",
          { class: "scene" },
          el(
            "div",
            {},
            el("h4", { text: `${String(index + 1).padStart(2, "0")} · ${scene.label}` }),
            el("div", { class: "meta", text: `frames ${scene.startFrame}-${scene.endFrame} · ${((scene.endFrame - scene.startFrame) / manifest.fps).toFixed(2)} s${scene.narration ? ` · binding ${scene.narration.bindingKey}` : " · no narration"}` }),
            el("div", { class: "text", text: scene.body }),
            scene.narration
              ? el(
                  "div",
                  { class: "heard" },
                  `script: ${scene.narration.expectedText}`,
                  el("br"),
                  `approved takes: ${scene.narration.approvedAssetIds.join(", ")} · active: ${scene.narration.activeAssetId}`,
                )
              : null,
          ),
          scene.narration ? badge(scene.narration.activeAssetId === scene.narration.approvedAssetIds[0] ? "primary take" : "alternate take", "info") : badge("no speech", "neutral"),
        ),
      ),
    ),
  );

// ---------------------------------------------------------------- productions

const PRODUCTION_STATES = ["QUEUED", "PREPARING", "RENDERING", "VERIFYING", "REPAIRING", "ASSEMBLING", "FINAL_VERIFYING", "BACKING_UP", "PAUSING", "PAUSED", "NEEDS_INPUT", "CANCELLING", "CANCELLED", "FAILED", "DELIVERED"];

const productions = async () => {
  const projectList = (await api("/api/v1/projects")).projects;
  const stateFilter = el("select", { id: "pf-state" }, el("option", { value: "" }, "Any state"), PRODUCTION_STATES.map((value) => el("option", { value }, humanState(value))));
  const projectFilter = el("select", { id: "pf-project" }, el("option", { value: "" }, "Any project"), projectList.map((project) => el("option", { value: project.id }, project.name)));
  const sinceFilter = el("select", { id: "pf-since" }, [
    el("option", { value: "" }, "Any date"),
    el("option", { value: "1" }, "Last 24 hours"),
    el("option", { value: "7" }, "Last 7 days"),
    el("option", { value: "30" }, "Last 30 days"),
  ]);
  const results = el("div", { "aria-live": "polite" });
  const more = el("button", { type: "button" }, "Load more");
  let cursor = null;
  let rows = [];
  // Only the newest request may draw: a slow answer for old filters is dropped.
  let latest = 0;

  const query = () => {
    const params = new URLSearchParams({ limit: "25" });
    if (stateFilter.value) params.set("state", stateFilter.value);
    if (projectFilter.value) params.set("projectId", projectFilter.value);
    if (sinceFilter.value) params.set("since", new Date(Date.now() - Number(sinceFilter.value) * 86_400_000).toISOString());
    if (cursor) params.set("cursor", cursor);
    return `/api/v1/jobs?${params}`;
  };
  const draw = () => {
    const filtered = Boolean(stateFilter.value || projectFilter.value || sinceFilter.value);
    results.replaceChildren(
      rows.length
        ? el(
            "div",
            { class: "table-wrap" },
            el(
              "table",
              {},
              el("thead", {}, el("tr", {}, el("th", { text: "Production" }), el("th", { text: "State" }), el("th", { text: "Updated" }), el("th", { text: "Failure" }))),
              el("tbody", {}, rows.map(jobRow)),
            ),
          )
        : filtered
          ? empty("No productions match these filters.", "Clear a filter to see more.")
          : empty("No productions yet.", "Open a project and start one."),
      cursor ? el("div", { style: "margin-top:12px" }, more) : null,
    );
  };
  const load = async (reset) => {
    if (reset) {
      cursor = null;
      rows = [];
    }
    const request = (latest += 1);
    more.disabled = true;
    try {
      const page = await api(query());
      if (request !== latest) return;
      rows = rows.concat(page.jobs);
      cursor = page.nextCursor;
      draw();
    } catch (error) {
      if (request !== latest) return;
      results.replaceChildren(errorPanel({ ...error, message: "Could not load productions. Retry." }));
    } finally {
      if (request === latest) more.disabled = false;
    }
  };
  for (const control of [stateFilter, projectFilter, sinceFilter]) control.addEventListener("change", () => void load(true));
  more.addEventListener("click", () => void load(false));
  await load(true);

  const body = el(
    "div",
    { class: "content" },
    pageHead("Productions", "Every production, newest first.", [el("a", { class: "button", href: "/app/projects" }, "Projects")]),
    el(
      "div",
      { class: "row filters", role: "search" },
      el("label", { class: "sr-only", for: "pf-state", text: "Filter by state" }),
      stateFilter,
      el("label", { class: "sr-only", for: "pf-project", text: "Filter by project" }),
      projectFilter,
      el("label", { class: "sr-only", for: "pf-since", text: "Filter by date" }),
      sinceFilter,
    ),
    results,
  );
  return shell("/app/productions", "Productions", body);
};

const eventLine = (event) => {
  const payload = event.payload ?? {};
  const detail =
    event.type === "chunk.progress"
      ? `frame ${payload.renderedFrames}/${payload.totalFrames}`
      : event.type === "artifact.committed"
        ? `sha256 ${short(payload.sha256, 10)} · ${payload.frames} frames`
        : event.type === "scene.state"
          ? `${payload.sceneId}: ${payload.status} · WER ${payload.wer}`
          : event.type === "job.state"
            ? `${payload.state}${payload.failureCode ? ` (${payload.failureCode})` : ""}`
            : event.type === "finding.opened"
              ? `${payload.code} · ${payload.severity}`
              : event.type === "decision.validated" || event.type === "decision.executed"
                ? `${payload.action ?? payload.decision ?? ""} ${payload.summary ?? ""}`
                : Object.keys(payload).length
                  ? JSON.stringify(payload).slice(0, 160)
                  : "";
  return el(
    "div",
    {},
    el("b", { text: event.type }),
    ` · ${new Date(event.occurredAt).toLocaleTimeString()}${detail ? ` · ${detail}` : ""}`,
  );
};

/** The stage a stopped production had reached, from the phase it recorded. */
const PHASE_STAGE = {
  planning: "PREPARING",
  scene_rendering: "RENDERING",
  render_rejected: "RENDERING",
  render_repair_required: "RENDERING",
  budget_exceeded: "RENDERING",
  disk_low: "RENDERING",
  narration_review: "VERIFYING",
  narration_unverified: "VERIFYING",
  no_approved_replacement: "VERIFYING",
  final_narration_unverified: "FINAL_VERIFYING",
  final_verification_failed: "FINAL_VERIFYING",
};

const milestoneList = (job) => {
  const order = ["PREPARING", "RENDERING", "VERIFYING", "ASSEMBLING", "FINAL_VERIFYING", "BACKING_UP", "DELIVERED"];
  const failed = ["FAILED", "NEEDS_INPUT"].includes(job.state);
  const reached = job.state === "REPAIRING" ? "VERIFYING" : failed ? (PHASE_STAGE[job.phase] ?? "PREPARING") : job.state;
  const currentIndex = order.indexOf(reached);
  return el(
    "ol",
    { class: "timeline" },
    order.map((state, index) => {
      const done = currentIndex > index || job.state === "DELIVERED";
      const stopped = failed && currentIndex === index;
      const now = !failed && currentIndex === index;
      return el(
        "li",
        { class: done ? "done" : stopped ? "fail" : now ? "now" : "" },
        el("span", { class: "node", "aria-hidden": "true" }),
        el("div", {}, el("div", { class: "label", text: humanState(state) }), el("div", { class: "when", text: done ? "completed" : stopped ? "stopped here" : now ? "in progress" : "pending" })),
      );
    }),
  );
};

const productionDetail = async (id) => {
  const [job, scenesData, findingsData, decisionsData, deliveries] = await Promise.all([
    api(`/api/v1/jobs/${id}`),
    api(`/api/v1/jobs/${id}/scenes`),
    api(`/api/v1/jobs/${id}/findings`),
    api(`/api/v1/jobs/${id}/decisions`),
    api("/api/v1/deliveries").catch(() => ({ deliveries: [] })),
  ]);
  const delivery = deliveries.deliveries.find((entry) => entry.jobId === id);
  const sceneByRow = new Map(scenesData.scenes.map((scene) => [scene.scene_id, scene]));
  const findings = findingsData.findings;
  const openFindings = findings.filter((finding) => finding.status === "OPEN");
  const eventLog = el("div", { class: "log", id: "event-log", "aria-live": "polite" });
  const statusBox = el("div", {});

  const act = (action) => async (event) => {
    const button = event.currentTarget;
    if (action === "cancel" && !confirm("Stop this production? In-flight provider charges may still apply.")) return;
    button.disabled = true;
    clear(statusBox);
    try {
      const result = await api(`/api/v1/jobs/${id}/${action}`, { method: "POST", body: {} });
      // A retry is a new production; show that one.
      if (action === "retry") navigate(result.url);
      else await render();
    } catch (error) {
      formError(statusBox, error);
      button.disabled = false;
    }
  };

  const remove = async (event) => {
    const button = event.currentTarget;
    const typed = prompt(`Permanently delete this production of ${job.projectName}? This removes Nightcut's copies and requests provider cleanup. Type DELETE to confirm.`);
    if (typed !== "DELETE") return;
    button.disabled = true;
    clear(statusBox);
    try {
      const result = await api(`/api/v1/jobs/${id}`, { method: "DELETE", body: { confirm: "DELETE" } });
      if (result.unresolvedProviderTranscripts.length) {
        alert(`Deleted from Nightcut. The provider did not confirm deletion of: ${result.unresolvedProviderTranscripts.join(", ")}`);
      }
      navigate("/app/productions");
    } catch (error) {
      formError(statusBox, error);
      button.disabled = false;
    }
  };

  const can = (action) => job.allowedActions.includes(action);
  const controls = [];
  if (can("pause")) controls.push(el("button", { onclick: act("pause") }, "Pause"));
  if (can("review")) controls.push(el("a", { class: "button primary", href: `/app/productions/${id}/review` }, "Review the decision"));
  if (can("resume")) {
    controls.push(
      job.state === "PAUSED"
        ? el("button", { class: "primary", onclick: act("resume") }, "Resume")
        : el("button", { onclick: act("resume") }, "Run the checks again"),
    );
  }
  if (can("retry")) controls.push(el("button", { onclick: act("retry") }, "Retry production"));
  if (can("cancel")) controls.push(el("button", { class: "danger", onclick: act("cancel") }, "Cancel"));
  if (delivery) controls.push(el("a", { class: "button primary", href: `/app/deliveries/${delivery.id}` }, "Open delivery"));
  if (can("delete")) controls.push(el("button", { class: "danger", onclick: remove }, "Delete"));

  const progressFrames = job.activeAttempt?.progress;
  const progressPercent = progressFrames?.totalFrames
    ? Math.round((progressFrames.renderedFrames / progressFrames.totalFrames) * 100)
    : null;

  const body = el(
    "div",
    { class: "content" },
    pageHead(
      `Production ${job.id.slice(-6)}`,
      `${job.projectName} · generation ${job.generation} · updated ${fmtRelative(job.updatedAt)}`,
      [el("a", { class: "button", href: "/app/productions" }, "All productions"), ...controls],
    ),
    statusBox,
    el(
      "div",
      { class: "panel" },
      el(
        "div",
        { class: "row" },
        badge(humanState(job.state), stateTone(job.state)),
        job.providerMode === "simulated" ? badge("SIMULATED", "warning") : null,
        el("span", {
          class: "muted",
          text:
            job.providerMode === "simulated" && job.state === "DELIVERED"
              ? "Demo delivery ready. Media checks ran on the real export; narration checks were simulated."
              : (STATE_COPY[job.state] ?? ""),
        }),
      ),
      job.failure
        ? el("div", { class: "alert warning", style: "margin-top:12px" }, el("strong", { text: job.failure.code }), el("p", { text: job.failure.message ?? "" }))
        : null,
      progressPercent !== null
        ? el(
            "div",
            { style: "margin-top:14px" },
            el("div", { class: "row small muted" }, el("span", { text: `Scene chunk ${job.activeAttempt.sceneId} · attempt ${job.activeAttempt.attempt}` }), el("span", { class: "spacer" }), el("span", { text: `${progressFrames.renderedFrames}/${progressFrames.totalFrames} frames` })),
            el("div", { class: "progress", role: "progressbar", "aria-valuenow": progressPercent, "aria-valuemin": "0", "aria-valuemax": "100" }, el("span", { style: `width:${progressPercent}%` })),
          )
        : null,
      el(
        "div",
        { class: "row small muted", style: "margin-top:12px" },
        el("span", { text: `Scenes verified ${job.counts?.verifiedScenes ?? 0}/${job.counts?.scenes ?? 0}` }),
        el("span", { text: `Chunks committed ${job.counts?.committedChunks ?? 0}/${job.counts?.chunks ?? 0}` }),
        el("span", { text: job.lease?.workerId ? `Lease held by ${job.lease.workerId}` : "No active worker lease" }),
        job.renderEta
          ? el("span", {
              title: job.renderEta.basis,
              text: job.renderEta.seconds === null ? job.renderEta.basis : `Rendering left: about ${fmtSeconds(job.renderEta.seconds)} (estimated)`,
            })
          : null,
      ),
    ),
    el(
      "div",
      { class: "grid cols-2", style: "margin-top:14px" },
      panel("Stages", milestoneList(job)),
      panel(
        "Scenes",
        scenesData.scenes.length
          ? el(
              "div",
              { class: "scenes" },
              scenesData.scenes.map((scene) =>
                el(
                  "div",
                  { class: "scene" },
                  el(
                    "div",
                    {},
                    el("h4", { text: scene.label }),
                    el("div", { class: "meta", text: `frames ${scene.start_frame}-${scene.end_frame} · take ${scene.active_asset_id ?? "none"}` }),
                    el("div", { class: "text", text: `script: ${scene.expected_text ?? "no narration"}` }),
                    scene.heard_text
                      ? el("div", { class: "heard", text: `${job.providerMode === "simulated" ? "simulated transcript" : "heard"}: ${scene.heard_text}` })
                      : null,
                  ),
                  job.providerMode === "simulated" && scene.narration_state === "PASS"
                    ? badge("SIMULATED MATCH", "warning")
                    : badge(scene.narration_state, stateTone(scene.narration_state)),
                ),
              ),
            )
          : el("p", { class: "small muted", text: "The scene plan is created when the worker starts preparing this production." }),
      ),
    ),
    panel(
      "Findings",
      openFindings.length
        ? el(
            "div",
            { class: "stack" },
            openFindings.map((finding) =>
              el(
                "div",
                { class: "alert warning" },
                el("strong", { text: `${finding.code} · ${finding.severity}` }),
                finding.expected ? el("p", { text: `Expected: ${finding.expected}` }) : null,
                finding.observed ? el("p", { text: `Observed: ${finding.observed}` }) : null,
                el("p", { class: "small muted", text: `Scene ${finding.scene_key ?? "n/a"}${finding.wer ? ` · WER ${finding.wer}` : ""}${finding.confidence ? ` · confidence ${Number(finding.confidence).toFixed(2)}` : ""}` }),
              ),
            ),
          )
        : el("p", { class: "small muted", text: "No open findings." }),
    ),
    panel(
      "Decisions",
      decisionsData.decisions.length
        ? el(
            "div",
            { class: "stack" },
            decisionsData.decisions.map((decision) =>
              el(
                "div",
                {},
                el("div", { class: "row" }, badge(decision.actor, "info"), el("strong", { text: decision.action ?? decision.validation_status }), el("span", { class: "small muted", text: decision.outcome ?? "" })),
                el("div", { class: "small muted", text: decision.proposal?.summary ?? decision.evidence?.detail ?? "" }),
              ),
            ),
          )
        : el("p", { class: "small muted", text: "No model or owner decisions have been recorded for this production." }),
    ),
    panel("Event trace", el("p", { class: "small muted", text: "Durable events in order. Reconnects replay from the last sequence id." }), eventLog),
  );

  followEvents(id, job.lastEventId ?? 0, eventLog, statusBox);

  return shell("/app/productions", "Production", body);
};

const EVENT_TYPES = [
  "job.state",
  "job.planned",
  "job.control_requested",
  "job.assembled",
  "job.budget_exceeded",
  "attempt.started",
  "chunk.progress",
  "chunk.reused",
  "chunk.silent_audio_added",
  "artifact.committed",
  "artifact.invalidated",
  "check.completed",
  "scene.state",
  "finding.opened",
  "decision.proposed",
  "decision.validated",
  "decision.executed",
  "policy.retry",
  "delivery.ready",
  "worker.recovered",
  "worker.stopping",
  "lease.status",
  "hold.status",
];

const closeStream = () => {
  clearTimeout(state.refreshTimer);
  state.stream?.source.close();
  state.stream = null;
};

/**
 * One event stream per viewed production, kept across redraws. Only an event
 * newer than the data on screen causes a refresh, so replayed history does not.
 */
const followEvents = (jobId, drawnThrough, log, statusBox) => {
  if (state.stream?.jobId !== jobId) {
    closeStream();
    const feed = { jobId, source: new EventSource(`/api/v1/jobs/${jobId}/events`), events: [], seen: 0 };
    state.stream = feed;
    const receive = (message) => {
      if (state.stream !== feed) return;
      let event;
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      if (event.sequence <= feed.seen) return;
      feed.seen = event.sequence;
      feed.events.push(event);
      if (feed.events.length > 200) feed.events.shift();
      feed.append(event);
      if (event.sequence > feed.drawnThrough) {
        clearTimeout(state.refreshTimer);
        state.refreshTimer = setTimeout(() => void render(), 600);
      }
    };
    for (const type of EVENT_TYPES) feed.source.addEventListener(type, receive);
    feed.source.onerror = () =>
      feed.status.replaceChildren(
        el("div", { class: "alert info" }, el("strong", { text: "Connection to the event stream dropped." }), el("p", { text: "Nightcut keeps working. The page reconnects automatically and replays missed events." })),
      );
    feed.source.onopen = () => feed.status.replaceChildren();
  }
  const feed = state.stream;
  feed.drawnThrough = drawnThrough;
  feed.status = statusBox;
  feed.append = (event) => {
    log.append(eventLine(event));
    if (log.childElementCount > 200) log.firstElementChild?.remove();
  };
  for (const event of feed.events) feed.append(event);
};

const reviewScreen = async (id) => {
  const [job, findingsData, scenesData] = await Promise.all([
    api(`/api/v1/jobs/${id}`),
    api(`/api/v1/jobs/${id}/findings`),
    api(`/api/v1/jobs/${id}/scenes`),
  ]);
  const back = el("a", { class: "button", href: `/app/productions/${id}` }, "Back to production");
  const open = job.state === "NEEDS_INPUT" ? findingsData.findings.filter((entry) => entry.status === "OPEN") : [];
  const takesOf = (entry) => JSON.parse(entry.approved_asset_ids_json ?? "[]");
  // Prefer a finding the owner can act on: one whose scene has another take.
  const finding = open.find((entry) => takesOf(entry).some((asset) => asset !== entry.active_asset_id)) ?? open[0];

  if (!finding) {
    return shell("/app/productions", "Review", el("div", { class: "content" }, pageHead("Review", "Nothing needs your input.", [back]), empty("No open findings.", "This production has no unresolved check waiting for a decision.")));
  }

  const scene = scenesData.scenes.find((entry) => entry.scene_id === finding.scene_key) ?? null;
  const message = el("div", {});
  const approved = scene ? takesOf(finding) : [];
  const alternatives = approved.filter((asset) => asset !== scene?.active_asset_id);
  const uncertain = ["NARRATION_UNCERTAIN", "FINAL_NARRATION_UNCERTAIN"].includes(finding.code);
  let chosen = alternatives[0] ?? "";
  const reason = el("input", { id: "reason", placeholder: "Why this decision is correct", value: "" });

  const decide = (decision, label, attrs = {}) =>
    el(
      "button",
      {
        ...attrs,
        onclick: async (event) => {
          const button = event.currentTarget;
          clear(message);
          if (["APPROVE_TAKE", "CONFIRM_ASR"].includes(decision) && !reason.value.trim()) {
            message.append(errorPanel({ message: "Write a short reason first. It is stored with the decision." }));
            reason.focus();
            return;
          }
          if (decision === "REJECT" && !confirm("Reject and cancel this production? Verified work is preserved.")) return;
          button.disabled = true;
          try {
            await api(`/api/v1/jobs/${id}/review`, {
              method: "POST",
              body: {
                findingId: finding.id,
                decision,
                ...(decision === "APPROVE_TAKE" ? { assetId: chosen } : {}),
                reason: reason.value,
                generation: job.generation,
              },
            });
            navigate(`/app/productions/${id}`);
          } catch (error) {
            formError(message, error);
            button.disabled = false;
          }
        },
      },
      label,
    );

  const body = el(
    "div",
    { class: "content" },
    pageHead("Review", `${job.projectName} · generation ${job.generation} · ${humanState(job.state)}`, [back]),
    message,
    el(
      "div",
      { class: "grid cols-2" },
      panel(
        "What was checked",
        el("dl", { class: "kv" }, el("dt", { text: "Finding" }), el("dd", { text: `${finding.code} (${finding.severity})` }), el("dt", { text: "Scene" }), el("dd", { text: finding.scene_key ? `${finding.scene_label} · ${finding.scene_key}` : "whole export" }), el("dt", { text: "Confidence" }), el("dd", { text: finding.confidence ? Number(finding.confidence).toFixed(3) : "not reported" }), el("dt", { text: "Transcript" }), el("dd", { class: "mono-line", text: finding.evidence?.transcriptId ?? "not stored" })),
        el("div", { class: "divider" }),
        finding.expected ? el("p", { class: "small muted", text: "Expected, from the approved brief" }) : null,
        finding.expected ? el("p", { class: "script-line", text: finding.expected }) : null,
        el("p", {
          class: "small muted",
          text: !finding.expected
            ? "Observed"
            : job.providerMode === "simulated"
              ? "Simulated transcript of this take (no speech recognition ran)"
              : "Heard, from the rendered audio",
        }),
        el("p", { class: "script-line", text: finding.observed ?? "" }),
        finding.evidence?.diff ? el("p", { class: "diff", text: finding.evidence.diff }) : null,
      ),
      panel(
        "Your decision",
        approved.length
          ? el("p", { class: "small muted", text: "Only takes approved in the brief can be selected. Nightcut never generates or downloads narration." })
          : null,
        scene && alternatives.length === 0
          ? el(
              "div",
              { class: "alert warning" },
              el("strong", { text: "No approved replacement is available." }),
              el("p", { text: "This scene has one approved take. Starting a new brief with a different approved take is the only way to change it." }),
            )
          : null,
        el(
          "div",
          { class: "stack" },
          approved.map((asset) =>
            el(
              "label",
              { class: "inline-check" },
              el("input", {
                type: "radio",
                name: "take",
                value: asset,
                checked: asset === chosen,
                disabled: asset === scene?.active_asset_id,
                onchange: () => {
                  chosen = asset;
                },
              }),
              el("span", {}, el("code", { text: asset }), asset === scene?.active_asset_id ? el("span", { class: "small muted", text: " (currently rendered)" }) : null),
            ),
          ),
        ),
        el("div", { class: "field", style: "margin-top:14px" }, el("label", { for: "reason", text: "Reason (stored with the decision)" }), reason),
        el(
          "div",
          { class: "row" },
          alternatives.length ? decide("APPROVE_TAKE", "Apply approved take and recheck", { class: "primary" }) : null,
          uncertain ? decide("CONFIRM_ASR", "I listened: the take is correct") : null,
          decide("RETRY_CONNECTION", "Run the checks again"),
          decide("REJECT", "Reject and cancel", { class: "danger" }),
        ),
        uncertain
          ? el("p", { class: "small muted", text: "A confirmation is reported as HUMAN_CONFIRMED, never as a machine pass." })
          : null,
      ),
    ),
    panel(
      "After you decide",
      el(
        "ul",
        { class: "small muted" },
        el("li", { text: "A take swap invalidates only the chunks that depend on this binding; every other scene keeps its verified hash." }),
        el("li", { text: "The worker re-renders that scene, re-transcribes its audio and compares it with the approved script again." }),
        el("li", { text: "The export is assembled and re-verified before any delivery is committed." }),
      ),
    ),
  );
  return shell("/app/productions", "Review", body);
};

// ------------------------------------------------------------------ deliveries

const deliveryRow = (delivery) =>
  el(
    "tr",
    {},
    el("td", {}, el("a", { href: `/app/deliveries/${delivery.id}` }, delivery.id)),
    el("td", {}, delivery.projectName, delivery.manifest.providerMode === "simulated" ? [" ", badge("SIMULATED", "warning")] : null),
    el("td", { class: "small muted", text: fmtTime(delivery.verifiedAt) }),
    el("td", { class: "small muted", text: fmtBytes(delivery.manifest.output.bytes) }),
    el("td", {}, badge(delivery.manifest.backup.state, delivery.manifest.backup.state === "LOCAL_ONLY" ? "warning" : "success")),
    el("td", { class: "small muted", text: delivery.expiresAt ? fmtTime(delivery.expiresAt) : "kept" }),
  );

const deliveriesScreen = async () => {
  const data = await api("/api/v1/deliveries");
  const projectNames = [...new Set(data.deliveries.map((delivery) => delivery.projectName))].sort();
  const projectFilter = el("select", { id: "df-project" }, el("option", { value: "" }, "Any project"), projectNames.map((name) => el("option", { value: name }, name)));
  const modeFilter = el("select", { id: "df-mode" }, [
    el("option", { value: "" }, "Any provider mode"),
    el("option", { value: "live" }, "Live providers"),
    el("option", { value: "simulated" }, "Simulated"),
  ]);
  const results = el("div", { "aria-live": "polite" });
  const head = el("thead", {}, el("tr", {}, el("th", { text: "Delivery" }), el("th", { text: "Project" }), el("th", { text: "Verified" }), el("th", { text: "Size" }), el("th", { text: "Backup" }), el("th", { text: "Retention" })));
  const draw = () => {
    const shown = data.deliveries.filter(
      (delivery) =>
        (!projectFilter.value || delivery.projectName === projectFilter.value) &&
        (!modeFilter.value || (delivery.manifest.providerMode === "simulated" ? "simulated" : "live") === modeFilter.value),
    );
    results.replaceChildren(
      shown.length
        ? el("div", { class: "table-wrap" }, el("table", {}, head, el("tbody", {}, shown.map(deliveryRow))))
        : empty("No deliveries match your filters.", "Clear a filter to see more."),
    );
  };
  projectFilter.addEventListener("change", draw);
  modeFilter.addEventListener("change", draw);
  draw();

  const body = el(
    "div",
    { class: "content" },
    pageHead("Deliveries", "Verified exports with captions and a report."),
    data.deliveries.length
      ? [
          el(
            "div",
            { class: "row filters", role: "search" },
            el("label", { class: "sr-only", for: "df-project", text: "Filter by project" }),
            projectFilter,
            el("label", { class: "sr-only", for: "df-mode", text: "Filter by provider mode" }),
            modeFilter,
          ),
          results,
        ]
      : empty("No finished exports yet.", "A delivery is created only after every required check passes."),
  );
  return shell("/app/deliveries", "Deliveries", body);
};

const deliveryDetail = async (id) => {
  const data = await api(`/api/v1/deliveries/${id}`);
  const report = data.report;
  const videoUrl = data.files.find((file) => file.kind === "mp4")?.url;
  const vttUrl = data.files.find((file) => file.kind === "vtt")?.url;

  const player = el("video", { class: "player", controls: true, preload: "metadata", playsinline: true, src: videoUrl });
  if (vttUrl) {
    player.append(el("track", { kind: "captions", src: vttUrl, srclang: "en", label: "English", default: true }));
  }

  const body = el(
    "div",
    { class: "content" },
    pageHead(`Delivery ${data.id.slice(-6)}`, `${report.projectName} · verified ${fmtTime(data.verifiedAt)}`, [
      el("a", { class: "button", href: "/app/deliveries" }, "All deliveries"),
      el("a", { class: "button", href: `/app/productions/${data.jobId}` }, "Production"),
    ]),
    report.providerMode === "simulated" && state.session?.providerMode !== "simulated"
      ? simulatedBanner("This delivery was made in simulated provider mode")
      : null,
    el(
      "div",
      { class: "grid cols-2" },
      el(
        "div",
        { class: "panel" },
        player,
        el("p", {
          class: "small muted",
          style: "margin-top:10px",
          text:
            report.providerMode === "simulated"
              ? "Captions come from the simulated transcript, with approximate timings."
              : "Captions are generated from the transcript of this exact file.",
        }),
      ),
      panel(
        "Output",
        el(
          "dl",
          { class: "kv" },
          el("dt", { text: "SHA-256" }),
          el("dd", { class: "mono-line", text: report.output?.sha256 }),
          el("dt", { text: "Size" }),
          el("dd", { text: fmtBytes(report.output?.bytes) }),
          el("dt", { text: "Frames" }),
          el("dd", { text: String(report.output?.frames ?? "unknown") }),
          el("dt", { text: "Duration" }),
          el("dd", { text: `${report.output?.durationSeconds?.toFixed(3) ?? "?"} s` }),
          el("dt", { text: "Resolution" }),
          el("dd", { text: `${report.output?.width} × ${report.output?.height} @ ${report.output?.fps}` }),
          el("dt", { text: "Streams" }),
          el("dd", { text: `${report.output?.videoCodec} + ${report.output?.audioCodec} ${report.output?.audioSampleRate} Hz` }),
        ),
        el("div", { class: "divider" }),
        el(
          "div",
          { class: "stack" },
          el("a", { class: "button primary", href: `/api/v1/deliveries/${data.id}/bundle.zip`, download: "" }, "Download everything (.zip)"),
          data.files.map((file) =>
            el(
              "a",
              file.kind === "report.html"
                ? { class: "button", href: file.url, target: "_blank" }
                : { class: "button", href: file.url, download: "" },
              `Download ${file.kind}`,
              el("span", { class: "mono-line", text: short(file.sha256, 10) }),
            ),
          ),
        ),
        el("p", { class: "small muted", style: "margin-top:10px", text: `Backup: ${data.manifest.backup.state}. ${report.limitations?.slice(-1)[0] ?? ""}` }),
      ),
    ),
    panel(
      "Checks",
      el(
        "div",
        { class: "table-wrap" },
        el(
          "table",
          {},
          el("thead", {}, el("tr", {}, el("th", { text: "Check" }), el("th", { text: "Status" }), el("th", { text: "Scope" }), el("th", { text: "Observed" }))),
          el(
            "tbody",
            {},
            report.checks.map((check) =>
              el(
                "tr",
                {},
                el("td", { text: check.type }),
                el("td", {}, badge(check.status, stateTone(check.status))),
                el("td", { class: "small muted", text: check.scope }),
                el("td", { class: "small muted", text: check.detail }),
              ),
            ),
          ),
        ),
      ),
    ),
    panel(
      "Narration",
      el(
        "div",
        { class: "table-wrap" },
        el(
          "table",
          {},
          el("thead", {}, el("tr", {}, el("th", { text: "Scene" }), el("th", { text: "Take" }), el("th", { text: "WER" }), el("th", { text: "Status" }), el("th", { text: report.providerMode === "simulated" ? "Simulated transcript" : "Heard" }))),
          el(
            "tbody",
            {},
            report.scenes.map((scene) =>
              el(
                "tr",
                {},
                el("td", { text: scene.label }),
                el("td", { class: "mono-line", text: scene.activeAssetId ?? "none" }),
                el("td", { class: "small muted", text: scene.wer === null ? "n/a" : scene.wer.toFixed(3) }),
                el("td", {}, badge(scene.status, stateTone(scene.status))),
                el("td", { class: "small muted", text: scene.heardText ?? "" }),
              ),
            ),
          ),
        ),
      ),
    ),
    panel(
      "Scope and limitations",
      el("p", { class: "small muted", text: `Checks performed: ${report.scope.join("; ")}.` }),
      el("p", { class: "small muted", text: report.limitations.join(" ") }),
      el("a", { class: "button", href: `/api/v1/deliveries/${id}/report.html`, target: "_blank" }, "Open the full report"),
    ),
  );
  return shell("/app/deliveries", "Delivery", body);
};

// ------------------------------------------------------------------- settings

const settingsNav = (active) =>
  el(
    "div",
    { class: "tabs" },
    [
      ["/app/settings/profile", "Profile"],
      ["/app/settings/connections", "Connections"],
      ["/app/settings/budgets", "Budgets"],
      ["/app/settings/data", "Data"],
    ].map(([href, label]) =>
      el("button", { role: "tab", "aria-selected": href === active ? "true" : "false", onclick: () => navigate(href) }, label),
    ),
  );

const profileSettings = async () => {
  const data = await api("/api/v1/profile");
  const profile = data.profile;
  const glossary = el("input", { value: (profile.glossary ?? []).join(", "), placeholder: "Nightcut, AssemblyAI, take" });
  const resolution = el(
    "select",
    {},
    ["1280x720", "1920x1080", "720x1280", "1080x1920"].map((option) =>
      el("option", { value: option, selected: option === profile.resolution }, option),
    ),
  );
  const fps = el("select", {}, [24, 25, 30, 60].map((option) => el("option", { value: String(option), selected: option === profile.fps }, String(option))));
  const retention = el("input", { type: "number", min: "1", max: "365", value: String(profile.retentionDays ?? 30) });
  const message = el("div", {});

  const body = el(
    "div",
    { class: "content" },
    pageHead("Settings", "Preferences are frozen into each new brief. Only the glossary changes how a production is checked: the manifest defines resolution and frame rate, and the worker deletes finished productions once the retention period frozen into their brief has passed."),
    settingsNav("/app/settings/profile"),
    panel(
      "Creator profile",
      el(
        "form",
        {
          onsubmit: async (event) => {
            event.preventDefault();
            clear(message);
            try {
              await api("/api/v1/profile", {
                method: "PUT",
                body: {
                  profile: {
                    resolution: resolution.value,
                    fps: Number(fps.value),
                    language: "en",
                    captions: ["srt", "vtt"],
                    glossary: glossary.value.split(",").map((entry) => entry.trim()).filter(Boolean),
                    loudnessTargetLufs: profile.loudnessTargetLufs ?? -16,
                    retentionDays: Number(retention.value),
                  },
                },
              });
              message.append(el("div", { class: "alert success" }, el("strong", { text: "Preferences saved." }), el("p", { text: "New briefs will record these values." })));
            } catch (error) {
              formError(message, error);
            }
          },
        },
        el("div", { class: "field" }, el("label", { text: "Output resolution" }), resolution),
        el("div", { class: "field" }, el("label", { text: "Frame rate" }), fps),
        el("div", { class: "field" }, el("label", { text: "Glossary terms (must be heard wherever the approved script says them)" }), glossary),
        el("div", { class: "field" }, el("label", { text: "Artifact retention after delivery (days)" }), retention),
        message,
        el("button", { class: "primary", type: "submit" }, "Save preferences"),
      ),
    ),
  );
  return shell("/app/settings/profile", "Settings", body);
};

const connectionSettings = async () => {
  const data = await api("/api/v1/connections");
  const resultBox = el("div", {});

  const testButton = (provider) =>
    el(
      "button",
      {
        onclick: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          button.textContent = "Testing from your Sprite…";
          clear(resultBox);
          try {
            const result = await api(`/api/v1/connections/${provider}/test`, { method: "POST", body: {} });
            resultBox.append(
              el(
                "div",
                { class: result.status === "VERIFIED" ? "alert success" : "alert error" },
                el("strong", { text: `${provider}: ${result.status}` }),
                el("p", { class: "mono-line", text: JSON.stringify(result.detail) }),
              ),
            );
          } catch (error) {
            formError(resultBox, error);
          }
          button.disabled = false;
          button.textContent = "Run connection test";
        },
      },
      "Run connection test",
    );

  const summaryOf = (provider) => data.summary.find((entry) => entry.provider === provider);
  const stateLines = (provider) => {
    const entry = summaryOf(provider);
    return [
      el("p", {}, badge(entry.state, stateTone(entry.state)), " ", el("span", { class: "small muted", text: `transport: ${entry.transport}` })),
      el("p", { class: "small muted", text: entry.evidence }),
      entry.inference
        ? el("p", {}, el("span", { class: "small", text: "Inference: " }), badge(entry.inference.state, stateTone(entry.inference.state)), " ", el("span", { class: "small muted", text: `${entry.inference.evidence}${entry.inference.at ? ` (${fmtTime(entry.inference.at)})` : ""}` }))
        : null,
    ];
  };

  const body = el(
    "div",
    { class: "content" },
    pageHead("Connections", "What was observed for each Sprites connector, and when. No provider secrets are entered in the browser."),
    settingsNav("/app/settings/connections"),
    el(
      "div",
      { class: "grid cols-2" },
      panel(
        "Ollama",
        stateLines("ollama"),
        el("p", { class: "small muted", text: "Used for the approved-action decision. It never selects a script, asset or shell command. The test lists models and runs no inference." }),
        testButton("ollama"),
      ),
      panel(
        "AssemblyAI",
        stateLines("assemblyai"),
        el("p", { class: "small muted", text: "Used for narration transcription in live mode. The approved script is never sent. The test checks authorization and transcribes nothing." }),
        testButton("assemblyai"),
      ),
    ),
    el("div", { style: "height:14px" }),
    resultBox,
    panel("Last checks", data.checks.length ? el("div", { class: "table-wrap" }, el("table", {}, el("thead", {}, el("tr", {}, el("th", { text: "Provider" }), el("th", { text: "Status" }), el("th", { text: "Checked" }), el("th", { text: "Elapsed" }))), el("tbody", {}, data.checks.map((check) => el("tr", {}, el("td", { text: check.provider }), el("td", {}, badge(check.status, stateTone(check.status))), el("td", { class: "small muted", text: fmtTime(check.checked_at) }), el("td", { class: "small muted", text: check.elapsed_ms ? `${check.elapsed_ms} ms` : "n/a" })))))) : el("p", { class: "small muted", text: "No connection test has run yet." })),
    panel(
      "Runtime",
      el("p", { class: "small muted", text: data.worker ? `Worker heartbeat ${fmtRelative(data.worker.at)}${data.worker.stale ? " (stale)" : ""}.` : "No worker heartbeat file." }),
      el("p", { class: "small muted", text: `Connector discovery: ${data.connectors.discovery.ok ? `${data.connectors.discovery.connections} connection(s)` : data.connectors.discovery.error}` }),
    ),
  );
  return shell("/app/settings/connections", "Settings", body);
};

const budgetSettings = async () => {
  const data = await api("/api/v1/budgets");
  const rows = Object.entries(data.effective);
  return shell(
    "/app/settings/profile",
    "Settings",
    el(
      "div",
      { class: "content" },
      pageHead("Budgets", "Hard limits are enforced by the worker. They are set in the service configuration."),
      settingsNav("/app/settings/budgets"),
      panel(
        "Effective limits",
        el(
          "div",
          { class: "table-wrap" },
          el(
            "table",
            {},
            el("thead", {}, el("tr", {}, el("th", { text: "Limit" }), el("th", { text: "Value" }))),
            el("tbody", {}, rows.map(([key, value]) => el("tr", {}, el("td", { text: key }), el("td", { class: "small muted", text: String(value) })))),
          ),
        ),
        el("p", { class: "small muted", style: "margin-top:10px", text: data.note }),
      ),
      panel(
        "Measured usage",
        Object.keys(data.usage).length
          ? el("dl", { class: "kv" }, Object.entries(data.usage).map(([metric, value]) => [el("dt", { text: metric }), el("dd", { text: String(value) })]))
          : el("p", { class: "small muted", text: "No usage recorded." }),
        el("p", { class: "small muted", text: "Transcribed seconds are metered from the provider's reported audio duration. Estimated provider prices are not claimed because this account has no plan." }),
      ),
    ),
  );
};

const dataSettings = async () => {
  return shell(
    "/app/settings/profile",
    "Settings",
    el(
      "div",
      { class: "content" },
      pageHead("Data", "Export metadata, inspect retention, and understand deletion."),
      settingsNav("/app/settings/data"),
      panel(
        "Export",
        el("p", { class: "small muted", text: "Exports project, production and delivery metadata as JSON. It never includes session tokens or provider credentials." }),
        el("a", { class: "button", href: "/api/v1/data/export" }, "Download metadata export"),
      ),
      panel(
        "Retention",
        el(
          "ul",
          { class: "small muted" },
          el("li", { text: "Every ten minutes the worker deletes finished productions whose retention period has passed. The period is the one frozen into each production's brief from your profile, and the Deliveries list shows each date. Productions waiting for review are never expired." }),
          el("li", { text: "The disk limit on the Budgets screen stops new work before the volume fills." }),
          el("li", { text: "Delivery backups are local to this Sprite. npm run backup writes a portable, hash-verified copy of the workspace that you can move off the Sprite, and npm run restore restores it into an empty data directory." }),
        ),
      ),
      panel(
        "Deletion",
        el("p", { class: "small muted", text: "Delete a finished production from its page, or a project with all its finished productions from the project page. This removes its records, working files, delivery and every stored file no other production uses. Usage totals are kept. Provider transcripts are deleted after each check; any the provider has not confirmed are retried and reported. Backup snapshots taken for other productions may still hold this production's metadata." }),
      ),
    ),
  );
};

// ----------------------------------------------------------------- public pages

const docs = async () => {
  const content = el(
    "div",
    {},
    el("section", { class: "section", style: "border-top:none;padding-top:24px" }, el("h1", { text: "Nightcut documentation" }), el("p", { class: "lead", text: "What runs where, how a production is verified, and what is not supported." })),
    el(
      "section",
      { class: "section" },
      el("h2", { id: "owner", text: "Owner setup" }),
      el("p", { class: "muted", text: "The application runs on a Fly.io Sprite. A web process serves the API, the event stream and this UI on loopback, the Sprite URL fronts it, and a separate worker process runs productions." }),
      el(
        "pre",
        { class: "log" },
        el("div", { text: "npm ci            # install locked dependencies, including the renderer" }),
        el("div", { text: "npm start         # serve the API and UI (set the owner login and password in .env first)" }),
        el("div", { text: "npm run worker    # run the durable job worker" }),
        el("div", { text: "npm run smoke     # register the sample project and run one real production" }),
      ),
      el("p", { class: "small muted", text: "Owner credentials are created once with a password of at least 12 characters. There is no public registration." }),
      el("h2", { style: "margin-top:26px", text: "How a production runs" }),
      el(
        "ol",
        { class: "muted" },
        el("li", { text: "A brief freezes the source hash, script, approved takes, bindings, output profile and policy." }),
        el("li", { text: "The worker claims the job with a fenced lease and plans bounded chunks per scene." }),
        el("li", { text: "Each chunk renders through the reviewed adapter, which rejects any take that is not approved for its binding." }),
        el("li", { text: "FFprobe and a full decode verify every committed chunk before its hash is recorded." }),
        el("li", { text: "Scene audio is transcribed and aligned with the approved script. A mismatch opens a blocking finding." }),
        el("li", { text: "A repair changes only the affected binding, invalidates only dependent chunks, and rechecks." }),
        el("li", { text: "Verified chunks are assembled once, decoded again, transcribed again, and captioned from the transcript." }),
      ),
      el("h2", { style: "margin-top:26px", text: "Limits and honest boundaries" }),
      el(
        "ul",
        { class: "muted" },
        el("li", { text: "English narration only. No streaming, sync or dictation transcription." }),
        el("li", { text: "Black, freeze and loudness results are advisory against the recorded thresholds, not broadcast certification." }),
        el("li", { text: "Transcription proves words, not performance quality or intent." }),
        el("li", { text: "Automatic off-Sprite backup requires an S3-compatible target; without one, deliveries are marked LOCAL_ONLY. A portable backup can be made and restored by hand with npm run backup and npm run restore." }),
        el("li", { text: "The model cannot run commands, edit code, add assets, spend money or publish." }),
      ),
    ),
    el(
      "section",
      { class: "section" },
      el("h2", { text: "Manifest v1" }),
      el("p", { class: "muted", text: "A project manifest declares the composition, the assets with their SHA-256 hashes, and the scenes. Frames are zero-based; start is inclusive and end is exclusive. Every frame must be covered exactly once." }),
      el("pre", { class: "log" }, el("div", { text: '{ "schemaVersion": 1, "compositionId": "Nightcut", "fps": 30, "scenes": [ ... ] }' })),
      el("p", { class: "small muted", text: "The schema is published in packages/contracts/project-manifest.v1.schema.json. Import rejects unknown properties, traversal paths, duplicate ids, missing assets, unapproved takes and anything outside the reviewed renderer source." }),
    ),
  );
  return publicLayout(content);
};

const SAMPLE_RUNS = [
  ["Clean delivery", "Three scenes render, every line matches the approved script, and the MP4 arrives with captions and a report."],
  ["Crash in the middle", "The worker is stopped halfway through a scene. A new worker takes over and keeps every scene that was already finished."],
  ["Wrong voice take", "One scene uses a take that says the wrong line. The check catches it, and only that scene is rendered again with the approved take."],
];

const demoPage = async () => {
  const content = el(
    "div",
    {},
    el(
      "section",
      { class: "section", style: "border-top:none;padding-top:24px" },
      el("h1", { text: "Sample runs" }),
      el("p", { class: "lead", text: "Nightcut ships with a three-scene sample project. Sign in to the workspace and start it to see each of these runs for yourself." }),
      el(
        "div",
        { class: "grid cols-3", style: "margin-top:20px" },
        SAMPLE_RUNS.map(([title, body]) => panel(title, el("p", { class: "small muted", text: body }))),
      ),
      el("p", { class: "small muted", style: "margin-top:14px", text: "Only the owner can start a run. Visitors can't upload code, media or prompts." }),
      el("div", { class: "row", style: "margin-top:18px" }, el("a", { class: "button primary", href: "/app" }, "Open the workspace"), el("a", { class: "button", href: "/docs" }, "Read the setup guide")),
    ),
  );
  return publicLayout(content);
};

const statusPage = async () => {
  let data = null;
  let failure = null;
  try {
    data = await api("/api/v1/status");
  } catch (error) {
    failure = error;
  }
  const content = el(
    "div",
    {},
    el("section", { class: "section", style: "border-top:none;padding-top:24px" }, el("h1", { text: "Service status" }), el("p", { class: "lead", text: "Last verified connector state, from this deployment. No infrastructure internals are shown." })),
    failure
      ? errorPanel(failure)
      : el(
          "div",
          {},
          panel(
            "Now",
            el("p", {}, badge(data.service, data.service === "operational" ? "success" : "warning"), el("span", { class: "small muted", text: ` checked ${fmtTime(data.checkedAt)}` })),
            el("p", { class: "small muted", text: data.worker ? `Worker heartbeat ${fmtRelative(data.worker.at)}${data.worker.stale ? ", stale" : ""}.` : "No worker heartbeat recorded." }),
          ),
          panel(
            "Connectors",
            el(
              "div",
              { class: "table-wrap" },
              el(
                "table",
                {},
                el("thead", {}, el("tr", {}, el("th", { text: "Provider" }), el("th", { text: "Transport" }), el("th", { text: "Connector" }), el("th", { text: "Evidence" }))),
                el(
                  "tbody",
                  {},
                  data.connectors.map((connector) =>
                    el(
                      "tr",
                      {},
                      el("td", { text: connector.provider }),
                      el("td", { class: "small muted", text: connector.transport }),
                      el("td", {}, badge(connector.state, stateTone(connector.state))),
                      el("td", { class: "small muted", text: `${connector.evidence}${connector.inference ? ` Inference ${connector.inference.state}: ${connector.inference.evidence}` : ""}` }),
                    ),
                  ),
                ),
              ),
            ),
            data.lastChecks.length ? el("p", { class: "small muted", style: "margin-top:10px", text: `Last check: ${data.lastChecks[0].provider} ${data.lastChecks[0].status} at ${fmtTime(data.lastChecks[0].checked_at)}.` }) : el("p", { class: "small muted", text: "No connection test has been run yet." }),
          ),
        ),
  );
  return publicLayout(content);
};

const privacyPage = async () => {
  const content = el(
    "div",
    {},
    el("section", { class: "section", style: "border-top:none;padding-top:24px" }, el("h1", { text: "Privacy and data" }), el("p", { class: "lead", text: "What Nightcut stores, what it sends to providers, and what it cannot promise." })),
    el(
      "section",
      { class: "section" },
      panel("What is stored", el("ul", { class: "muted" }, el("li", { text: "Project manifests, approved briefs, scene plans and the SHA-256 of every committed artifact." }), el("li", { text: "Durable events, checks, findings, decisions and usage records." }), el("li", { text: "Session tokens hashed at rest. No provider credentials in the database or the browser." }))),
      panel("What leaves this Sprite", el("ul", { class: "muted" }, el("li", { text: "Rendered audio for each scene and for the final export is uploaded to AssemblyAI for transcription. The approved script is not sent to AssemblyAI." }), el("li", { text: "For a repair decision, the Ollama connector receives codes, bounded redacted log lines, scene ids, the approved take list, and the expected and heard narration of the failing scene." }), el("li", { text: "Nightcut asks the provider to delete each transcript once its words are stored here, and records whether that was confirmed. Retention of uploaded audio is governed by the provider." }), el("li", { text: "In simulated provider mode nothing is sent to either provider." }))),
      panel("Deletion", el("p", { class: "muted", text: "Deleting a finished production removes its local records and files and requests deletion of any provider transcript not yet confirmed. Provider retention outside Nightcut's control is reported, never assumed." })),
      panel("Contact", el("p", { class: "muted", text: "This is a single-owner deployment operated by the project author for the Hacksgiving 2026 submission." })),
    ),
  );
  return publicLayout(content);
};

const notFound = async () =>
  publicLayout(
    el(
      "section",
      { class: "section", style: "border-top:none;padding-top:48px" },
      el("h1", { text: "We couldn't find that page." }),
      el("p", { class: "lead", text: "The address may be out of date." }),
      el("a", { class: "button primary", href: "/" }, "Back to the landing page"),
    ),
  );

const errorPage = (error) =>
  publicLayout(
    el(
      "section",
      { class: "section", style: "border-top:none;padding-top:48px" },
      el("h1", { text: "Something went wrong." }),
      el("p", { class: "lead", text: "Try again. The request reference is in the browser console if you need to report it." }),
      errorPanel(error),
      el("a", { class: "button primary", href: location.pathname }, "Retry"),
    ),
  );

// -------------------------------------------------------------------- routing

const routes = [
  { pattern: /^\/$/, render: landing },
  { pattern: /^\/sign-in$/, render: signIn, public: true },
  { pattern: /^\/docs$/, render: docs },
  { pattern: /^\/demo$/, render: demoPage },
  { pattern: /^\/status$/, render: statusPage },
  { pattern: /^\/privacy$/, render: privacyPage },
  { pattern: /^\/app$/, render: overview, owner: true },
  { pattern: /^\/app\/projects$/, render: projects, owner: true },
  { pattern: /^\/app\/projects\/([A-Za-z0-9_-]+)$/, render: projectDetail, owner: true },
  { pattern: /^\/app\/projects\/([A-Za-z0-9_-]+)\/productions\/new$/, render: newProduction, owner: true },
  { pattern: /^\/app\/productions$/, render: productions, owner: true },
  { pattern: /^\/app\/productions\/([A-Za-z0-9_-]+)$/, render: productionDetail, owner: true },
  { pattern: /^\/app\/productions\/([A-Za-z0-9_-]+)\/review$/, render: reviewScreen, owner: true },
  { pattern: /^\/app\/deliveries$/, render: deliveriesScreen, owner: true },
  { pattern: /^\/app\/deliveries\/([A-Za-z0-9_-]+)$/, render: deliveryDetail, owner: true },
  { pattern: /^\/app\/settings\/profile$/, render: profileSettings, owner: true },
  { pattern: /^\/app\/settings\/connections$/, render: connectionSettings, owner: true },
  { pattern: /^\/app\/settings\/budgets$/, render: budgetSettings, owner: true },
  { pattern: /^\/app\/settings\/data$/, render: dataSettings, owner: true },
];

const render = async () => {
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const sequence = (state.renderSequence += 1);
  // A slower, older render must never draw over a newer one.
  const draw = (view) => {
    if (sequence !== state.renderSequence) return false;
    root.replaceChildren(view);
    return true;
  };
  const showSignIn = async () => {
    closeStream();
    sessionCache.value = null;
    history.replaceState({}, "", "/sign-in");
    await loadSession(true).catch(() => null);
    draw(await signIn());
  };

  const match = routes.find((route) => route.pattern.test(path));
  // Leaving a production page ends its stream and any pending refresh.
  const viewed = /^\/app\/productions\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
  if (state.stream && state.stream.jobId !== viewed) closeStream();
  try {
    if (!match) {
      draw(await notFound());
      return;
    }
    const params = path.match(match.pattern).slice(1);
    await loadSession().catch(() => null);
    if (match.owner) {
      const session = await loadSession();
      if (!session.authenticated) {
        await showSignIn();
        return;
      }
    }
    const view = await match.render(...params);
    const scroll = window.scrollY;
    if (!draw(view)) return;
    const arrived = state.drawnPath !== path + location.hash;
    state.drawnPath = path + location.hash;
    if (!arrived) {
      // A live refresh keeps the reader where they were.
      window.scrollTo(0, scroll);
      return;
    }
    const target = location.hash ? document.getElementById(location.hash.slice(1)) : null;
    if (target) target.scrollIntoView();
    else window.scrollTo(0, 0);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await showSignIn();
      return;
    }
    draw(errorPage(error));
    console.error(error);
  }
};

void render();
