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
  route: { path: location.pathname, params: null },
  stream: null,
  refreshTimer: null,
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
  if (["NEEDS_INPUT", "UNCERTAIN", "WARN", "PAUSED", "PAUSING"].includes(value)) return "warning";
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
    this.detail = error?.detail ?? null;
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
  const parsed = text ? JSON.parse(text) : null;
  if (!response.ok) throw new ApiError(parsed?.error, response.status);
  return parsed?.data ?? parsed;
};

const errorPanel = (error) => {
  const panel = el(
    "div",
    { class: "alert error", role: "alert" },
    el("strong", { text: `${error.code}: ${error.message}` }),
    error.action ? el("p", { text: error.action }) : null,
    error.detail ? el("p", { class: "mono-line", text: error.detail }) : null,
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
  if (path === location.pathname) return;
  history[options.replace ? "replaceState" : "pushState"]({}, "", path);
  void render();
};

document.addEventListener("click", (event) => {
  const anchor = event.target.closest("a");
  if (!anchor) return;
  if (anchor.target === "_blank" || anchor.hasAttribute("download")) return;
  const href = anchor.getAttribute("href");
  if (!href || !href.startsWith("/") || href.startsWith("//")) return;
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

  return el("div", { class: "shell" }, sidebar, el("main", { class: "main", id: "main" }, topbar, content));
};

const publicLayout = (content) =>
  el(
    "main",
    { class: "public", id: "main" },
    el(
      "nav",
      { class: "public-nav" },
      el("a", { class: "brand", href: "/" }, el("span", { class: "brand-mark", "aria-hidden": "true" }), "Nightcut"),
      el(
        "div",
        { class: "links" },
        el("a", { href: "/#how" }, "How it works"),
        el("a", { href: "/demo" }, "Live sample"),
        el("a", { href: "/docs" }, "Documentation"),
        el("a", { href: "/status" }, "Status"),
        el("a", { class: "button primary", href: "/app" }, "Open production workspace"),
      ),
    ),
    content,
    el(
      "footer",
      { class: "footer" },
      el("span", { text: "Nightcut. Personal video production agent on Fly.io Sprites." }),
      el("a", { href: "/docs" }, "Docs"),
      el("a", { href: "/privacy" }, "Privacy"),
      el("a", { href: "/status" }, "Status"),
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

const landing = async () => {
  const content = el(
    "div",
    {},
    el(
      "section",
      { class: "hero" },
      el(
        "div",
        {},
        el("p", { class: "badge accent", text: "Personal video production agent" }),
        el("h1", { text: "Hand over your video project. Come back to the finished export." }),
        el(
          "p",
          {
            text:
              "Nightcut runs on its own Fly.io Sprite. It preserves completed scenes, recovers interrupted renders, checks spoken narration against your approved script and delivers your MP4 and captions.",
          },
        ),
        el(
          "div",
          { class: "cta" },
          el("a", { class: "button primary", href: "/app" }, "Open production workspace"),
          el("a", { class: "button", href: "/demo" }, "Try a live sample"),
          el("a", { class: "button ghost", href: "/docs" }, "Read the setup docs"),
        ),
        el("p", { class: "small muted", style: "margin-top:18px", text: "For structured Remotion projects. Creative decisions stay with you." }),
      ),
      el(
        "div",
        { class: "hero-frame", "aria-hidden": "true" },
        el("div", { class: "bar" }, el("i"), el("i"), el("i")),
        el(
          "div",
          { class: "shot" },
          el("span", { class: "kicker", text: "Scene 02 / Narration check" }),
          el("span", { class: "line", text: "Every spoken line is checked against your approved script." }),
          el("span", { class: "sub", text: "1280 × 720 · 30 fps · H.264 · AAC 48 kHz" }),
        ),
        el("div", { class: "strip" }, el("span", { class: "on" }), el("span", { class: "on" }), el("span"), el("span")),
      ),
    ),
    el(
      "section",
      { class: "section" },
      el("h2", { text: "A render can finish late, fail halfway, or finish with the wrong take." }),
      el(
        "p",
        {
          class: "lead",
          text:
            "Nightcut treats those as production states, not surprises. Completed scenes keep their hashes, interrupted attempts are retried, and spoken narration is transcribed from the delivered audio and compared with the script you approved.",
        },
      ),
      el(
        "div",
        { class: "steps" },
        el(
          "div",
          { class: "step" },
          el("span", { class: "num", text: "Step 01" }),
          el("h3", { text: "Hand off" }),
          el("p", { text: "Register a reviewed Remotion project, approve the manifest, the takes and the output profile." }),
        ),
        el(
          "div",
          { class: "step" },
          el("span", { class: "num", text: "Step 02" }),
          el("h3", { text: "Render" }),
          el("p", { text: "A managed worker renders bounded scene ranges on the Sprite, commits each one, and survives restarts." }),
        ),
        el(
          "div",
          { class: "step" },
          el("span", { class: "num", text: "Step 03" }),
          el("h3", { text: "Verify and deliver" }),
          el("p", { text: "FFprobe and a full decode, a transcript check per scene, then the MP4, captions and a report." }),
        ),
      ),
    ),
    el(
      "section",
      { class: "section", id: "how" },
      el("h2", { text: "Recovery is a trace you can read" }),
      el(
        "p",
        {
          class: "lead",
          text:
            "Each production keeps a durable event log: scene committed, attempt interrupted, decision validated, artifact invalidated, delivery ready. If the worker dies, the next one reclaims the lease and renders only what is missing.",
        },
      ),
      el(
        "p",
        {},
        el("a", { href: "/app/productions" }, "Open a production to read its real event trace"),
        " or ",
        el("a", { href: "/docs" }, "read how state and leases work"),
        ".",
      ),
    ),
    el(
      "section",
      { class: "section" },
      el("h2", { text: "Supported projects and limits" }),
      el(
        "div",
        { class: "grid cols-2" },
        panel(
          "Manifest v1",
          el(
            "ul",
            { class: "small muted" },
            el("li", { text: "1 to 100 scenes and up to 200 declared assets." }),
            el("li", { text: "1280×720, 1920×1080, and matching portrait sizes." }),
            el("li", { text: "24, 25, 30 or 60 fps, English narration." }),
            el("li", { text: "Every frame covered exactly once; no gaps or overlaps." }),
            el("li", { text: "Approved takes only. The adapter resolves IDs the manifest already declared." }),
          ),
        ),
        panel(
          "What Nightcut will not do",
          el(
            "ul",
            { class: "small muted" },
            el("li", { text: "It will not invent narration, assets or display text." }),
            el("li", { text: "It will not rewrite your approved script to make a failing take pass." }),
            el("li", { text: "It will not run arbitrary commands from the model." }),
            el("li", { text: "It will not claim a check passed without running it." }),
          ),
        ),
      ),
    ),
    el(
      "section",
      { class: "section" },
      el("h2", { text: "Start with the sample production" }),
      el("p", { class: "lead", text: "The workspace ships with a three-scene sample whose second take deliberately disagrees with its approved line, so the narration check has something real to catch." }),
      el("a", { class: "button primary", href: "/app" }, "Open production workspace"),
    ),
  );
  return publicLayout(content);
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
          alert(`${error.code}: ${error.message}`);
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
      el("div", { class: "stat" }, el("dt", { text: "Active productions" }), el("dd", { text: data.activeJobs.length })),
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
    el("p", { class: "small muted", text: "Browser imports are limited to a validated manifest and allowlisted media for a reviewed source. Code registration stays with the operator CLI." }),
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

const projects = async () => {
  const data = await api("/api/v1/projects");
  const body = el(
    "div",
    { class: "content" },
    pageHead("Projects", "Validated manifests and their revisions.", [el("a", { class: "button", href: "/app/productions" }, "Productions")]),
    data.projects.length
      ? el(
          "div",
          { class: "grid cols-2" },
          data.projects.map((project) =>
            panel(
              null,
              el("h3", {}, el("a", { href: `/app/projects/${project.id}` }, project.name)),
              el("p", { class: "small muted", text: `${project.composition_id} · ${project.versions} revision(s) · source ${project.registered_source_id}` }),
              el("p", { class: "mono-line", text: `manifest ${short(project.latest_hash)}` }),
              el("p", { class: "small muted", text: `Registered ${fmtTime(project.created_at)}` }),
            ),
          ),
        )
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

  const startButton = el(
    "button",
    {
      class: "primary",
      disabled: !latestVersionId,
      onclick: async (event) => {
        const button = event.currentTarget;
        clear(note);
        if (!confirm("Start production?\n\nThe approved brief freezes the source, script, takes and output settings. Rendered audio is sent to AssemblyAI and bounded redacted diagnostics to the model provider.")) return;
        button.disabled = true;
        button.textContent = "Checking resources…";
        try {
          const brief = await api(`/api/v1/projects/${id}/briefs`, {
            method: "POST",
            body: { versionId: latestVersionId, allowApprovedTakeSwap: true, consent: true },
          });
          const job = await api("/api/v1/jobs", {
            method: "POST",
            body: { briefId: brief.briefId, briefHash: brief.hash, consentConfirmed: true },
            idempotencyKey: crypto.randomUUID(),
          });
          navigate(`/app/productions/${job.jobId}`);
        } catch (error) {
          formError(note, error);
          button.disabled = false;
          button.textContent = "Start production";
        }
      },
    },
    "Start production",
  );

  const body = el(
    "div",
    { class: "content" },
    pageHead(data.project.name, `${manifest?.compositionId ?? data.project.composition_id} · source ${data.project.registered_source_id}`, [
      el("a", { class: "button", href: "/app/projects" }, "All projects"),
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
        : empty("No productions for this project.", "Start one from the button above."),
    ),
  );
  return shell("/app/projects", "Project", body);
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

const productions = async () => {
  const data = await api("/api/v1/jobs?limit=50");
  const body = el(
    "div",
    { class: "content" },
    pageHead("Productions", "Every production, newest first.", [el("a", { class: "button", href: "/app/projects" }, "Projects")]),
    data.jobs.length
      ? el(
          "div",
          { class: "table-wrap" },
          el(
            "table",
            {},
            el("thead", {}, el("tr", {}, el("th", { text: "Production" }), el("th", { text: "State" }), el("th", { text: "Updated" }), el("th", { text: "Failure" }))),
            el("tbody", {}, data.jobs.map(jobRow)),
          ),
        )
      : empty("No productions yet.", "Open a project and start one."),
  );
  return shell("/app/productions", "Productions", body);
};

const eventLine = (event) => {
  const payload = event.payload ?? {};
  const detail =
    event.event_type === "chunk.progress"
      ? `frame ${payload.renderedFrames}/${payload.totalFrames}`
      : event.event_type === "artifact.committed"
        ? `sha256 ${short(payload.sha256, 10)} · ${payload.frames} frames`
        : event.event_type === "scene.state"
          ? `${payload.sceneId}: ${payload.status} · WER ${payload.wer}`
          : event.event_type === "job.state"
            ? `${payload.state}${payload.failureCode ? ` (${payload.failureCode})` : ""}`
            : event.event_type === "finding.opened"
              ? `${payload.code} · ${payload.severity}`
              : event.event_type === "decision.validated" || event.event_type === "decision.executed"
                ? `${payload.action ?? payload.outcome ?? ""} ${payload.summary ?? ""}`
                : Object.keys(payload).length
                  ? JSON.stringify(payload).slice(0, 160)
                  : "";
  return el(
    "div",
    {},
    el("b", { text: event.event_type }),
    ` · ${new Date(event.occurredAt).toLocaleTimeString()}${detail ? ` · ${detail}` : ""}`,
  );
};

const milestoneList = (job) => {
  const order = ["PREPARING", "RENDERING", "VERIFYING", "ASSEMBLING", "FINAL_VERIFYING", "BACKING_UP", "DELIVERED"];
  const currentIndex = order.indexOf(job.state);
  const failed = ["FAILED", "NEEDS_INPUT"].includes(job.state);
  return el(
    "ol",
    { class: "timeline" },
    order.map((state, index) => {
      const done = currentIndex > index || job.state === "DELIVERED";
      const now = currentIndex === index;
      return el(
        "li",
        { class: done ? "done" : now ? "now" : failed && index === Math.max(currentIndex, 0) ? "fail" : "" },
        el("span", { class: "node", "aria-hidden": "true" }),
        el("div", {}, el("div", { class: "label", text: humanState(state) }), el("div", { class: "when", text: done ? "completed" : now ? "in progress" : "pending" })),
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
    button.disabled = true;
    clear(statusBox);
    try {
      await api(`/api/v1/jobs/${id}/${action}`, { method: "POST", body: {} });
      await render();
    } catch (error) {
      formError(statusBox, error);
      button.disabled = false;
    }
  };

  const controls = [];
  if (job.allowedActions.includes("pause")) controls.push(el("button", { onclick: act("pause") }, "Pause"));
  if (job.allowedActions.includes("resume")) controls.push(el("button", { class: "primary", onclick: act("resume") }, "Resume"));
  if (job.allowedActions.includes("review")) controls.push(el("a", { class: "button primary", href: `/app/productions/${id}/review` }, "Review the decision"));
  if (job.allowedActions.includes("retry")) controls.push(el("button", { onclick: act("retry") }, "Retry production"));
  if (job.allowedActions.includes("cancel")) controls.push(el("button", { class: "danger", onclick: act("cancel") }, "Cancel"));
  if (delivery) controls.push(el("a", { class: "button primary", href: `/app/deliveries/${delivery.id}` }, "Open delivery"));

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
      el("div", { class: "row" }, badge(humanState(job.state), stateTone(job.state)), el("span", { class: "muted", text: STATE_COPY[job.state] ?? "" })),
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
                    scene.heard_text ? el("div", { class: "heard", text: `heard: ${scene.heard_text}` }) : null,
                  ),
                  badge(scene.narration_state, stateTone(scene.narration_state)),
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

  // Stream real events, then refresh structured state.
  if (state.stream) state.stream.close();
  const stream = new EventSource(`/api/v1/jobs/${id}/events`);
  state.stream = stream;
  const append = (event) => {
    eventLog.append(eventLine(event));
    if (eventLog.childElementCount > 200) eventLog.firstElementChild?.remove();
  };
  for (const type of [
    "job.state",
    "chunk.progress",
    "artifact.committed",
    "artifact.invalidated",
    "scene.state",
    "finding.opened",
    "decision.validated",
    "decision.executed",
    "delivery.ready",
    "worker.recovered",
    "hold.status",
  ]) {
    stream.addEventListener(type, (message) => {
      try {
        append(JSON.parse(message.data));
      } catch {
        /* ignore malformed frame */
      }
      if (state.refreshTimer) clearTimeout(state.refreshTimer);
      state.refreshTimer = setTimeout(() => void render(), 600);
    });
  }
  stream.onerror = () => {
    statusBox.replaceChildren(
      el("div", { class: "alert info" }, el("strong", { text: "Connection to the event stream dropped." }), el("p", { text: "Nightcut keeps working. The page reconnects automatically and replays missed events." })),
    );
  };

  return shell("/app/productions", "Production", body);
};

const reviewScreen = async (id) => {
  const [job, findingsData, scenesData] = await Promise.all([
    api(`/api/v1/jobs/${id}`),
    api(`/api/v1/jobs/${id}/findings`),
    api(`/api/v1/jobs/${id}/scenes`),
  ]);
  const finding = findingsData.findings.find((entry) => entry.status === "OPEN") ?? findingsData.findings[0];
  const scene = finding ? scenesData.scenes.find((entry) => entry.scene_id === finding.scene_key) : null;
  const message = el("div", {});

  if (!finding) {
    return shell("/app/productions", "Review", el("div", { class: "content" }, pageHead("Review", "Nothing needs your input."), empty("No open findings.", "This production has no unresolved check."), el("p", {}, el("a", { href: `/app/productions/${id}` }, "Back to the production"))));
  }

  const approved = scene ? JSON.parse(finding.approved_asset_ids_json ?? "[]") : [];
  const alternatives = approved.filter((asset) => asset !== scene?.active_asset_id);
  let chosen = alternatives[0] ?? "";
  const reason = el("input", { placeholder: "Why this take is correct", value: "Owner confirmed the approved take for this scene." });
  const noReplacement =
    alternatives.length === 0
      ? el(
          "div",
          { class: "alert warning" },
          el("strong", { text: "No approved replacement is available." }),
          el("p", { text: "This scene has one approved take and the brief did not approve another. Starting a new brief with a different approved take is the only way to change it. Nightcut will not generate narration." }),
        )
      : null;

  const submit = el(
    "button",
    {
      class: "primary",
      onclick: async (event) => {
        const button = event.currentTarget;
        clear(message);
        if (!chosen) {
          message.append(errorPanel(Object.assign(new Error("No approved take is available for this scene."), { code: "NO_APPROVED_TAKE", action: "Approve a take in a new brief." })));
          return;
        }
        button.disabled = true;
        button.textContent = "Saving decision…";
        try {
          await api(`/api/v1/jobs/${id}/review`, {
            method: "POST",
            body: { findingId: finding.id, decision: "APPROVE_TAKE", assetId: chosen, reason: reason.value, generation: job.generation },
          });
          navigate(`/app/productions/${id}`);
        } catch (error) {
          formError(message, error);
          button.disabled = false;
          button.textContent = "Apply approved take";
        }
      },
    },
    "Apply approved take and recheck the scene",
  );

  const body = el(
    "div",
    { class: "content" },
    pageHead("Review", `${job.projectName} · generation ${job.generation} · ${humanState(job.state)}`, [el("a", { class: "button", href: `/app/productions/${id}` }, "Back to production")]),
    message,
    el(
      "div",
      { class: "grid cols-2" },
      panel(
        "What was checked",
        el("dl", { class: "kv" }, el("dt", { text: "Finding" }), el("dd", { text: `${finding.code} (${finding.severity})` }), el("dt", { text: "Scene" }), el("dd", { text: `${finding.scene_label ?? "n/a"} · ${finding.scene_key ?? ""}` }), el("dt", { text: "Confidence" }), el("dd", { text: finding.confidence ? Number(finding.confidence).toFixed(3) : "not reported" }), el("dt", { text: "Transcript" }), el("dd", { class: "mono-line", text: finding.evidence?.transcriptId ?? "not stored" })),
        el("div", { class: "divider" }),
        el("p", { class: "small muted", text: "Expected, from the approved brief" }),
        el("p", { class: "mono-line", style: "color:var(--text)", text: finding.expected ?? "" }),
        el("p", { class: "small muted", text: "Heard, from the rendered audio" }),
        el("p", { class: "mono-line", style: "color:var(--text)", text: finding.observed ?? "" }),
        finding.evidence?.diff ? el("p", { class: "diff", text: finding.evidence.diff }) : null,
      ),
      panel(
        "Approved takes for this binding",
        el("p", { class: "small muted", text: "Only takes approved in the brief can be selected. Nightcut never generates or downloads narration." }),
        noReplacement,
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
                onchange: () => {
                  chosen = asset;
                },
              }),
              el("span", {}, el("code", { text: asset }), asset === scene?.active_asset_id ? el("span", { class: "small muted", text: " (currently rendered)" }) : null),
            ),
          ),
        ),
        el("div", { class: "field", style: "margin-top:14px" }, el("label", { text: "Reason (stored with the decision)" }), reason),
        alternatives.length === 0 ? null : submit,
      ),
    ),
    panel(
      "After you decide",
      el(
        "ul",
        { class: "small muted" },
        el("li", { text: "Only the chunks that depend on this binding are invalidated; every other scene keeps its verified hash." }),
        el("li", { text: "The worker re-renders that scene, re-transcribes its audio and compares it with the approved script again." }),
        el("li", { text: "The export is assembled and re-verified before any delivery is committed." }),
      ),
    ),
  );
  return shell("/app/productions", "Review", body);
};

// ------------------------------------------------------------------ deliveries

const deliveriesScreen = async () => {
  const data = await api("/api/v1/deliveries");
  const body = el(
    "div",
    { class: "content" },
    pageHead("Deliveries", "Verified exports with captions and a report."),
    data.deliveries.length
      ? el(
          "div",
          { class: "table-wrap" },
          el(
            "table",
            {},
            el("thead", {}, el("tr", {}, el("th", { text: "Delivery" }), el("th", { text: "Project" }), el("th", { text: "Verified" }), el("th", { text: "Size" }), el("th", { text: "Backup" }))),
            el(
              "tbody",
              {},
              data.deliveries.map((delivery) =>
                el(
                  "tr",
                  {},
                  el("td", {}, el("a", { href: `/app/deliveries/${delivery.id}` }, delivery.id)),
                  el("td", { text: delivery.projectName }),
                  el("td", { class: "small muted", text: fmtTime(delivery.verifiedAt) }),
                  el("td", { class: "small muted", text: fmtBytes(delivery.manifest.output.bytes) }),
                  el("td", {}, badge(delivery.manifest.backup.state, delivery.manifest.backup.state === "LOCAL_ONLY" ? "warning" : "success")),
                ),
              ),
            ),
          ),
        )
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
    el(
      "div",
      { class: "grid cols-2" },
      el("div", { class: "panel" }, player, el("p", { class: "small muted", style: "margin-top:10px", text: "Captions are generated from the transcript of this exact file." })),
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
          data.files.map((file) =>
            el(
              "a",
              { class: "button", href: file.url, download: file.kind === "mp4" ? "" : null },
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
          el("thead", {}, el("tr", {}, el("th", { text: "Scene" }), el("th", { text: "Take" }), el("th", { text: "WER" }), el("th", { text: "Status" }), el("th", { text: "Heard" }))),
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
    pageHead("Settings", "Preferences for future productions. Existing briefs keep their frozen settings."),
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
              message.append(el("div", { class: "alert success" }, el("strong", { text: "Preferences saved." }), el("p", { text: "New briefs will use these values." })));
            } catch (error) {
              formError(message, error);
            }
          },
        },
        el("div", { class: "field" }, el("label", { text: "Output resolution" }), resolution),
        el("div", { class: "field" }, el("label", { text: "Frame rate" }), fps),
        el("div", { class: "field" }, el("label", { text: "Glossary terms (critical words that must be heard)" }), glossary),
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

  const body = el(
    "div",
    { class: "content" },
    pageHead("Connections", "Actual transport, last check and failure reason. No provider secrets are entered in the browser."),
    settingsNav("/app/settings/connections"),
    el(
      "div",
      { class: "grid cols-2" },
      panel(
        "Ollama",
        el("p", {}, badge(data.connectors.ollama.status.transport, data.connectors.ollama.status.transport === "gateway" ? "success" : "warning")),
        el("p", { class: "small muted", text: data.connectors.ollama.status.detail }),
        el("p", { class: "small muted", text: "Used for diagnosis and the approved-action decision. It never selects a script, asset or shell command." }),
        testButton("ollama"),
      ),
      panel(
        "AssemblyAI",
        el("p", {}, badge(data.connectors.assemblyai.status.transport, data.connectors.assemblyai.status.transport === "none" ? "error" : data.connectors.assemblyai.status.transport === "gateway" ? "success" : "warning")),
        el("p", { class: "small muted", text: data.connectors.assemblyai.status.detail }),
        el("p", { class: "small muted", text: "Used for narration transcription. Rendered audio is uploaded per scene; the approved script is never sent." }),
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
      pageHead("Budgets", "Hard limits are enforced by the worker. Saved changes apply to future productions only."),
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
          el("li", { text: "Attempts: 7 days. Logs: 30 days. Demo outputs: 24 hours." }),
          el("li", { text: "Owner artifacts: 30 days after delivery by default, configurable in the profile." }),
          el("li", { text: "Backups: local to this Sprite until an off-Sprite target is configured." }),
        ),
      ),
      panel(
        "Deletion",
        el("p", { class: "small muted", text: "Deleting a production cancels it first, then removes its attempts and artifact references. Provider transcripts are deleted after each check, and the deletion result is recorded." }),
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
      el("p", { class: "muted", text: "The application runs on a Fly.io Sprite. One process serves the API, the event stream and this UI on loopback; the Sprite URL fronts it." }),
      el(
        "pre",
        { class: "log" },
        el("div", { text: "make bootstrap    # install locked dependencies and check ffmpeg, node and the browser" }),
        el("div", { text: "make provision    # create/select the Sprite, install services, set the owner password" }),
        el("div", { text: "make smoke        # register the sample project and run one real production" }),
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
        el("li", { text: "Off-Sprite backup requires an S3-compatible target; without one, deliveries are marked LOCAL_ONLY." }),
        el("li", { text: "The model cannot run commands, edit code, add assets, spend money or publish." }),
      ),
    ),
    el(
      "section",
      { class: "section" },
      el("h2", { text: "Manifest v1" }),
      el("p", { class: "muted", text: "A project manifest declares the composition, the assets with their SHA-256 hashes, and the scenes. Frames are zero-based; start is inclusive and end is exclusive. Every frame must be covered exactly once." }),
      el("pre", { class: "log" }, el("div", { text: '{ "schemaVersion": 1, "compositionId": "Nightcut", "fps": 30, "scenes": [ ... ] }' })),
      el("p", { class: "small muted", text: "The schema is published in packages/contracts/project-manifest.v1.schema.json. Import rejects unknown properties, traversal paths, duplicate ids, missing assets and unapproved takes." }),
    ),
  );
  return publicLayout(content);
};

const demoPage = async () => {
  const content = el(
    "div",
    {},
    el(
      "section",
      { class: "section", style: "border-top:none;padding-top:24px" },
      el("h1", { text: "Live sample" }),
      el("p", { class: "lead", text: "Nightcut is deployed in owner mode on one Sprite. The public demo workload is a separate deployment with its own quota and its own fixtures; that second Sprite is not provisioned on this account." }),
      el("div", { class: "alert info" }, el("strong", { text: "Scope notice" }), el("p", { text: "Nothing on this page starts a job or shows a simulated run. Public visitors cannot submit code, media or prompts." })),
      el(
        "div",
        { class: "grid cols-3", style: "margin-top:16px" },
        el("div", { class: "step" }, el("span", { class: "num", text: "Scenario 01" }), el("h3", { text: "Normal delivery" }), el("p", { text: "Three scenes render, narration matches the approved script, and the export is delivered with captions and a report." })),
        el("div", { class: "step" }, el("span", { class: "num", text: "Scenario 02" }), el("h3", { text: "Interrupted render" }), el("p", { text: "The worker is killed mid-scene, the lease expires, and the replacement worker reuses every committed chunk." })),
        el("div", { class: "step" }, el("span", { class: "num", text: "Scenario 03" }), el("h3", { text: "Wrong take repair" }), el("p", { text: "The rendered take says the wrong line, the check fails, and an approved replacement is applied to that scene only." })),
      ),
      el("p", { style: "margin-top:18px" }, el("a", { class: "button primary", href: "/app/deliveries" }, "Open the delivery list"), " ", el("a", { class: "button", href: "/docs" }, "Read the documentation")),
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
            el("p", {}, badge(data.service, "success"), el("span", { class: "small muted", text: ` checked ${fmtTime(data.checkedAt)}` })),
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
                el("thead", {}, el("tr", {}, el("th", { text: "Provider" }), el("th", { text: "Transport" }), el("th", { text: "Configured" }))),
                el(
                  "tbody",
                  {},
                  data.connectors.map((connector) =>
                    el("tr", {}, el("td", { text: connector.provider }), el("td", { class: "small muted", text: connector.transport }), el("td", {}, badge(connector.configured ? "configured" : "not configured", connector.configured ? "success" : "neutral"))),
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
      panel("What leaves this Sprite", el("ul", { class: "muted" }, el("li", { text: "Rendered audio for each scene is uploaded to AssemblyAI for transcription. The approved script is not sent." }), el("li", { text: "Redacted evidence (codes, bounded log lines, scene ids and the approved take list) is sent to the Ollama connector for a repair decision." }), el("li", { text: "Transcripts are deleted from the provider after the check; the result is stored locally." }))),
      panel("Deletion", el("p", { class: "muted", text: "Deleting a production cancels it, removes local references and requests provider transcript deletion. Provider retention outside Nightcut's control is reported, never assumed." })),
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
  state.route = { path, params: null };

  const match = routes.find((route) => route.pattern.test(path));
  try {
    if (!match) {
      root.replaceChildren(await notFound());
      return;
    }
    const params = path.match(match.pattern).slice(1);
    if (match.owner) {
      const session = await loadSession();
      if (!session.authenticated) {
        history.replaceState({}, "", "/sign-in");
        root.replaceChildren(await signIn());
        return;
      }
    }
    if (state.stream && !path.startsWith("/app/productions/")) {
      state.stream.close();
      state.stream = null;
    }
    const view = await match.render(...params);
    root.replaceChildren(view);
    const main = document.getElementById("main");
    if (main && !path.startsWith("/app/productions/")) main.focus?.();
    window.scrollTo({ top: 0, behavior: "instant" in window ? "auto" : "auto" });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      history.replaceState({}, "", "/sign-in");
      root.replaceChildren(await signIn());
      return;
    }
    root.replaceChildren(errorPage(error));
    console.error(error);
  }
};

void render();
