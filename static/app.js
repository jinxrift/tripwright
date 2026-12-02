(() => {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const form = $("#plan-form");
  const submitBtn = $("#submit");
  const stopBtn = $("#stop");
  const stage = $("#stage");
  const emptyEl = $("#empty");
  const progressEl = $("#progress");
  const progressText = $("#progress-text");
  const progressBar = $("#progress-bar");
  const errorEl = $("#error");
  const errorText = $("#error-text");
  const planEl = $("#plan");
  const STORE_KEY = "tripwright:last";

  const EXAMPLES = [
    { destination: "Kyoto, Japan", days: 4, travelers: 2, month: "November", budget: "mid-range", pace: "balanced", currency: "USD", interests: ["Food", "History", "Photography"], notes: "" },
    { destination: "Goa, India", days: 3, travelers: 4, month: "December", budget: "budget", pace: "relaxed", currency: "INR", interests: ["Nature", "Nightlife", "Food"], notes: "Group of friends, prefer beaches away from the crowds." },
    { destination: "Lisbon, Portugal", days: 5, travelers: 2, month: "May", budget: "mid-range", pace: "packed", currency: "EUR", interests: ["Art and museums", "Food"], notes: "Vegetarian." },
  ];

  let controller = null;
  let lastRequest = null;
  let lastPlan = null;

  /* ---------- helpers ---------- */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function show(which) {
    emptyEl.hidden = which !== "empty";
    progressEl.hidden = which !== "progress";
    errorEl.hidden = which !== "error";
    planEl.hidden = which !== "plan";
    stage.setAttribute("aria-busy", which === "progress" ? "true" : "false");
  }

  function setBusy(busy) {
    submitBtn.disabled = busy;
    submitBtn.textContent = busy ? "Planning…" : "Plan my trip";
    stopBtn.hidden = !busy;
  }

  function readForm() {
    const fd = new FormData(form);
    return {
      destination: String(fd.get("destination") || "").trim(),
      days: Number(fd.get("days")),
      travelers: Number(fd.get("travelers")),
      month: String(fd.get("month") || ""),
      budget: String(fd.get("budget")),
      pace: String(fd.get("pace")),
      currency: String(fd.get("currency")),
      interests: fd.getAll("interests").map(String),
      notes: String(fd.get("notes") || "").trim(),
    };
  }

  function fillForm(v) {
    form.destination.value = v.destination || "";
    form.days.value = v.days || 3;
    form.travelers.value = v.travelers || 1;
    form.month.value = v.month || "";
    form.currency.value = v.currency || "USD";
    form.notes.value = v.notes || "";
    for (const r of form.querySelectorAll('input[name="budget"]')) r.checked = r.value === v.budget;
    for (const r of form.querySelectorAll('input[name="pace"]')) r.checked = r.value === v.pace;
    for (const c of form.querySelectorAll('input[name="interests"]')) c.checked = (v.interests || []).includes(c.value);
  }

  /* ---------- health indicator ---------- */
  async function checkHealth() {
    const dot = $("#status-dot");
    const text = $("#status-text");
    try {
      const res = await fetch("/api/health");
      const h = await res.json();
      if (!h.ok) {
        dot.className = "dot bad";
        text.textContent = "Ollama isn't running";
      } else if (!h.model_available) {
        dot.className = "dot warn";
        text.textContent = `${h.model} not installed`;
      } else {
        dot.className = "dot ok";
        text.textContent = `${h.model} ready`;
      }
      if (h.max_days) form.days.max = h.max_days;
    } catch {
      dot.className = "dot bad";
      text.textContent = "Server unreachable";
    }
  }

  /* ---------- generation ---------- */
  function updateProgress(text, totalDays) {
    const done = (text.match(/"day"\s*:/g) || []).length;
    if (done === 0) {
      progressText.textContent = "Thinking through the route…";
      progressBar.value = 5;
    } else {
      const n = Math.min(done, totalDays);
      progressText.textContent = `Drafting day ${n} of ${totalDays}…`;
      progressBar.value = Math.min(95, Math.round((n / totalDays) * 100) - 5 + 10);
    }
  }

  function parsePlan(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start === -1 || end <= start) throw new Error("The model returned an unreadable answer. Try again.");
      data = JSON.parse(text.slice(start, end + 1));
    }
    if (!data || !Array.isArray(data.days) || data.days.length === 0) {
      throw new Error("The model didn't return any days. Try again, or try a smaller trip.");
    }
    return data;
  }

  async function generate(payload) {
    if (controller) controller.abort();
    controller = new AbortController();
    lastRequest = payload;
    setBusy(true);
    progressBar.value = 3;
    progressText.textContent = "Starting the model…";
    show("progress");
    stage.scrollIntoView({ behavior: "smooth", block: "start" });

    let buffer = "";
    let text = "";
    try {
      const res = await fetch("/api/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Request failed (${res.status}).`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.error) throw new Error(msg.error);
          if (msg.t) {
            text += msg.t;
            updateProgress(text, payload.days);
          }
        }
      }
      const plan = parsePlan(text);
      renderPlan(plan, payload);
      saveState(plan, payload);
    } catch (err) {
      if (err.name === "AbortError") {
        show(lastPlan ? "plan" : "empty");
      } else {
        errorText.textContent = err.message || "Something went wrong.";
        show("error");
      }
    } finally {
      setBusy(false);
      controller = null;
    }
  }

  /* ---------- rendering ---------- */
  function renderPlan(plan, req) {
    lastPlan = plan;
    planEl.replaceChildren();

    const head = el("header", "plan-head");
    head.append(el("h2", null, plan.trip_title || `${req.destination} itinerary`));
    if (plan.overview) head.append(el("p", "overview", plan.overview));

    const facts = el("ul", "facts");
    facts.append(el("li", null, `${plan.days.length} ${plan.days.length === 1 ? "day" : "days"}`));
    facts.append(el("li", null, `${req.travelers} ${req.travelers === 1 ? "traveler" : "travelers"}`));
    if (plan.budget_estimate) facts.append(el("li", null, `About ${plan.budget_estimate} per person`));
    head.append(facts);

    const toolbar = el("div", "toolbar");
    const copyBtn = el("button", "btn ghost small", "Copy as text");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(planToText(plan));
        copyBtn.textContent = "Copied";
      } catch {
        copyBtn.textContent = "Copy failed";
      }
      setTimeout(() => (copyBtn.textContent = "Copy as text"), 1800);
    });
    const printBtn = el("button", "btn ghost small", "Print or save as PDF");
    printBtn.type = "button";
    printBtn.addEventListener("click", () => window.print());
    const regenBtn = el("button", "btn ghost small", "Regenerate");
    regenBtn.type = "button";
    regenBtn.addEventListener("click", () => generate(lastRequest));
    toolbar.append(copyBtn, printBtn, regenBtn);
    head.append(toolbar);
    planEl.append(head);

    plan.days.forEach((day, i) => {
      const section = el("section", "day");
      const dh = el("div", "day-head");
      dh.append(el("span", "day-no", String(day.day || i + 1)));
      const title = el("h3");
      title.append(el("small", null, `Day ${day.day || i + 1}`), document.createTextNode(day.theme || ""));
      dh.append(title);
      section.append(dh);

      const list = el("ol", "timeline");
      for (const a of day.activities || []) {
        const li = el("li", "stop");
        const top = el("div", "stop-top");
        top.append(el("span", "stop-time", a.time || ""), el("h4", null, a.title || ""));
        li.append(top);
        if (a.details) li.append(el("p", null, a.details));
        if (a.est_cost) li.append(el("span", "cost", a.est_cost));
        list.append(li);
      }
      section.append(list);
      planEl.append(section);
    });

    if (Array.isArray(plan.tips) && plan.tips.length) {
      const tips = el("section", "tips");
      tips.append(el("h3", null, "Good to know"));
      const ul = el("ul");
      for (const t of plan.tips) ul.append(el("li", null, t));
      tips.append(ul);
      planEl.append(tips);
    }

    show("plan");
  }

  function planToText(plan) {
    const out = [plan.trip_title || "Itinerary", "", plan.overview || ""];
    if (plan.budget_estimate) out.push(`Estimated budget: ${plan.budget_estimate} per person`);
    for (const d of plan.days) {
      out.push("", `Day ${d.day}: ${d.theme}`);
      for (const a of d.activities || []) {
        out.push(`- ${a.time}: ${a.title}. ${a.details || ""}${a.est_cost ? ` (${a.est_cost})` : ""}`);
      }
    }
    if (plan.tips && plan.tips.length) {
      out.push("", "Tips");
      for (const t of plan.tips) out.push(`- ${t}`);
    }
    return out.join("\n");
  }

  /* ---------- persistence ---------- */
  function saveState(plan, req) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ plan, req }));
    } catch { /* storage unavailable */ }
  }

  function restoreState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (saved && saved.plan && saved.req) {
        fillForm(saved.req);
        lastRequest = saved.req;
        renderPlan(saved.plan, saved.req);
        return;
      }
    } catch { /* ignore corrupt state */ }
    show("empty");
  }

  /* ---------- wiring ---------- */
  const exampleBox = $("#examples");
  for (const ex of EXAMPLES) {
    const b = el("button", "example");
    b.type = "button";
    b.append(el("strong", null, ex.destination), el("small", null, `${ex.days} days, ${ex.budget}`));
    b.addEventListener("click", () => {
      fillForm(ex);
      form.destination.focus();
    });
    exampleBox.append(b);
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const payload = readForm();
    form.destination.classList.add("touched");
    if (!payload.destination) {
      form.destination.focus();
      return;
    }
    const max = Number(form.days.max) || 10;
    payload.days = Math.max(1, Math.min(max, payload.days || 1));
    payload.travelers = Math.max(1, Math.min(20, payload.travelers || 1));
    generate(payload);
  });

  stopBtn.addEventListener("click", () => controller && controller.abort());
  $("#retry").addEventListener("click", () => lastRequest && generate(lastRequest));

  checkHealth();
  restoreState();
})();
