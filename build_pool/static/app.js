"use strict";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

let latestState = null;
let pollTimer = null;
let busy = 0;

/* ----------------------------------------------------------------- tabs */

$$(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    $$(".tab").forEach((t) => {
      t.classList.toggle("active", t === tab);
      t.setAttribute("aria-selected", t === tab ? "true" : "false");
    });
    $$(".tabpane").forEach((pane) => {
      pane.classList.toggle("active", pane.id === "pane-" + tab.dataset.tab);
    });
  });
});

/* ---------------------------------------------------------------- toast */

let toastTimer = null;
function toast(message, kind = "") {
  const el = $("#toast");
  el.textContent = message;
  el.className = "toast show " + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = "toast " + kind;
  }, 5200);
}

/* --------------------------------------------------------------- render */

function setGauge(prefix, used, cap) {
  $("#used-" + prefix).textContent = used;
  $("#cap-" + prefix).textContent = cap;
  const free = cap - used;
  $("#free-" + prefix).textContent = free;
  const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
  $("#fill-" + prefix).style.width = pct + "%";
}

function renderBuilds(state) {
  const tbody = $("#builds-table tbody");
  tbody.innerHTML = "";
  const rows = state.builds.filter((b) => b.status === "running");
  if (!rows.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td colspan="7" style="color:var(--muted)">暂无在跑构建</td>';
    tbody.appendChild(tr);
  }
  rows.forEach((b) => {
    const tr = document.createElement("tr");
    const atPeak = b.need_slots === 0 && b.need_licenses === 0;
    tr.innerHTML =
      `<td>${b.id}</td>` +
      `<td>${escapeHtml(b.name)}</td>` +
      `<td>${b.peak_slots} / ${b.peak_licenses}</td>` +
      `<td>${b.alloc_slots} / ${b.alloc_licenses}</td>` +
      `<td>${b.need_slots} / ${b.need_licenses}</td>` +
      `<td><span class="pill running">running</span></td>` +
      `<td>${atPeak ? '<span class="pill peak">已足峰值</span>' : ""}</td>`;
    tbody.appendChild(tr);
  });

  const active = state.builds.filter((b) => b.status === "running");
  fillSelect($("#acquire-build"), active);
  fillSelect($("#finish-build"), active);
  syncAcquireLimits();
}

function syncAcquireLimits() {
  const state = latestState;
  if (!state) return;
  const form = $("#acquire-form");
  const id = Number.parseInt(form.build_id.value, 10);
  const build = state.builds.find((b) => b.id === id && b.status === "running");
  const note = $("#acquire-note");
  if (!build) {
    note.textContent = "";
    return;
  }
  note.textContent =
    `本轮最多可领 ${build.need_slots} 槽 / ${build.need_licenses} 许可证；` +
    `当前全局空闲 ${state.free.slots} 槽 / ${state.free.licenses} 许可证。`;
}

function fillSelect(select, builds) {
  const previous = select.value;
  select.innerHTML = "";
  if (!builds.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "（没有在跑构建）";
    select.appendChild(opt);
    select.disabled = true;
    return;
  }
  select.disabled = false;
  builds.forEach((b) => {
    const opt = document.createElement("option");
    opt.value = String(b.id);
    opt.textContent = `#${b.id} ${b.name}（已占 ${b.alloc_slots}/${b.alloc_licenses}，峰值 ${b.peak_slots}/${b.peak_licenses}）`;
    select.appendChild(opt);
  });
  if (builds.some((b) => String(b.id) === previous)) select.value = previous;
}

function renderOrder(state) {
  const list = $("#order-list");
  const verdict = $("#verdict");
  list.innerHTML = "";
  verdict.className = "verdict";
  if (!state.safe || !state.order) {
    verdict.classList.add("unsafe");
    verdict.textContent = "当前状态不安全：没有一条能让所有构建依次领足峰值、完工并归还的顺序。";
    return;
  }
  if (!state.order.length) {
    verdict.classList.add("safe");
    verdict.textContent = "当前没有在跑构建；任何新启动只要峰值不超过总容量即可接受。";
    return;
  }
  state.order.forEach((step) => {
    const li = document.createElement("li");
    li.innerHTML =
      `<span class="idx">${step.step}</span>` +
      `<span class="need">${escapeHtml(step.name)} 还需领取 ` +
      `<b>${step.need_slots}</b> 槽 / <span class="lic">${step.need_licenses}</span> 许可` +
      `（当时空闲 ${step.available_slots} 槽 / ${step.available_licenses} 许可）` +
      ` → 完工归还 ${step.frees_slots} 槽 / ${step.frees_licenses} 许可</span>` +
      `<span class="arrow ok">✓ 可行</span>`;
    list.appendChild(li);
  });
  verdict.classList.add("safe");
  verdict.textContent = `安全：存在一条 ${state.order.length} 步的可行完成顺序，按此顺序每个构建都能领足峰值并归还全部资源。`;
}

function renderHistory(state) {
  const ul = $("#history-list");
  ul.innerHTML = "";
  if (!state.history.length) {
    ul.innerHTML = '<li class="accepted"><span>暂无记录</span><span class="meta">—</span></li>';
    return;
  }
  state.history.forEach((h) => {
    const li = document.createElement("li");
    li.className = h.accepted ? "accepted" : "rejected";
    const time = (h.at || "").replace("T", " ").replace("+00:00", " UTC");
    li.innerHTML =
      `<span>${h.accepted ? "✔" : "✘"} ${escapeHtml(h.message)}</span>` +
      `<span class="meta">${escapeHtml(time)}</span>`;
    ul.appendChild(li);
  });
}

function render(state) {
  latestState = state;
  setGauge("slots", state.used.slots, state.capacity.slots);
  setGauge("licenses", state.used.licenses, state.capacity.licenses);
  const badge = $("#safe-badge");
  badge.className = "safe-badge " + (state.safe ? "safe" : "unsafe");
  badge.textContent = state.safe ? "✓ 状态安全" : "✘ 无可行完成顺序";
  renderBuilds(state);
  renderOrder(state);
  renderHistory(state);

  const shrinkForm = $("#shrink-form");
  if (shrinkForm && !shrinkForm.dataset.touched) {
    shrinkForm.slots.value = state.capacity.slots;
    shrinkForm.licenses.value = state.capacity.licenses;
  }
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/* ---------------------------------------------------------------- fetch */

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    ...options,
  });
  let body = null;
  try {
    body = await response.json();
  } catch (err) {
    body = { ok: false, error: `响应解析失败（HTTP ${response.status}）` };
  }
  return { response, body };
}

async function refresh({ quiet = true } = {}) {
  const { response, body } = await api("/api/state");
  if (!response.ok || !body.ok) {
    if (!quiet) toast(body.error || "刷新失败", "err");
    return;
  }
  render(body.state);
}

function setBusy(delta) {
  busy += delta;
  $$("form button.primary").forEach((b) => {
    b.disabled = busy > 0;
  });
}

async function submitForm(form, path, buildPayload, successMessage) {
  const payload = buildPayload();
  if (payload === null) return;
  setBusy(1);
  try {
    const { response, body } = await api(path, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (response.ok && body.ok) {
      render(body.state);
      toast(successMessage(body), "ok");
    } else {
      if (body.state) render(body.state);
      toast(body.error || `请求失败（HTTP ${response.status}）`, "err");
    }
  } catch (err) {
    toast("网络错误：" + err.message, "err");
  } finally {
    setBusy(-1);
  }
}

/* ---------------------------------------------------------------- forms */

function intValue(input) {
  const n = Number.parseInt(input.value, 10);
  return Number.isFinite(n) ? n : NaN;
}

$("#start-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const name = form.name.value.trim();
  const peak_slots = intValue(form.peak_slots);
  const peak_licenses = intValue(form.peak_licenses);
  if (!name) return toast("请填写构建名称", "err");
  if (!Number.isFinite(peak_slots) || !Number.isFinite(peak_licenses)) {
    return toast("峰值必须是整数", "err");
  }
  submitForm(
    form,
    "/api/builds",
    () => ({ name, peak_slots, peak_licenses }),
    (body) => {
      const order = body.state.order;
      return order && order.length
        ? `已启动 ${name}；当前完成顺序共 ${order.length} 步。`
        : `已启动 ${name}。`;
    }
  ).then(() => {
    form.name.value = "";
    form.name.focus();
  });
});

$("#shrink-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const slots = intValue(form.slots);
  const licenses = intValue(form.licenses);
  if (!Number.isFinite(slots) || !Number.isFinite(licenses)) {
    return toast("目标容量必须是整数", "err");
  }
  submitForm(
    form,
    "/api/shrink",
    () => ({ slots, licenses }),
    () => `缩容成功：${slots} 槽 / ${licenses} 许可证。`
  );
});

$("#shrink-form").addEventListener("input", (event) => {
  event.currentTarget.dataset.touched = "1";
});

$("#acquire-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const build_id = Number.parseInt(form.build_id.value, 10);
  const slots = intValue(form.slots);
  const licenses = intValue(form.licenses);
  if (!Number.isFinite(build_id)) return toast("请选择构建", "err");
  if (!Number.isFinite(slots) || !Number.isFinite(licenses)) {
    return toast("领取量必须是整数", "err");
  }
  submitForm(
    form,
    `/api/builds/${build_id}/acquire`,
    () => ({ slots, licenses }),
    () => `已领取 ${slots} 槽 / ${licenses} 许可证。`
  );
});

$("#acquire-build").addEventListener("change", () => {
  if (latestState) syncAcquireLimits();
});

/* ------------------------------------------------------- one-shot walk */

function clearWalkResult() {
  const panel = $("#walk-result");
  panel.hidden = true;
  panel.innerHTML = "";
}

function renderWalkResult(report) {
  const panel = $("#walk-result");
  panel.hidden = false;
  panel.className = "walk-result ok";
  const completed = report.completed || [];
  const skipped = report.skipped || [];
  let html =
    `<div class="walk-head">✔ 本次演练已确认完工 <b>${completed.length}</b> 个构建` +
    `（演练版本 epoch=${report.epoch}）：</div><ul class="walk-list">`;
  completed.forEach((c) => {
    html +=
      `<li><b>#${c.id} ${escapeHtml(c.name)}</b>：按实际占用补领 ` +
      `${c.topped_up_slots} 槽 / ${c.topped_up_licenses} 许可证至峰值，` +
      `完工归还 ${c.returned_slots} 槽 / ${c.returned_licenses} 许可证</li>`;
  });
  html += "</ul>";
  if (skipped.length) {
    html += `<div class="walk-skip">另有 ${skipped.length} 个点击时列出的构建已不在跑，已跳过、未改动：` +
      skipped.map((s) => escapeHtml(`#${s.id} ${s.name}（${s.reason}）`)).join("；") +
      "</div>";
  }
  panel.innerHTML = html;
}

function renderWalkAbort(message) {
  const panel = $("#walk-result");
  panel.hidden = false;
  panel.className = "walk-result err";
  panel.innerHTML =
    `<div class="walk-head">✘ 演练已中止，未改动任何容量和占用</div>` +
    `<div class="walk-skip">原因：${escapeHtml(message)}</div>`;
}

$("#walk-order-btn").addEventListener("click", async () => {
  if (!latestState) return toast("状态尚未加载", "err");
  // Snapshot the builds listed on the page *at click time*; the server
  // revalidates everything against the real database inside one transaction.
  const epoch = latestState.epoch;
  const targetIds = latestState.builds
    .filter((b) => b.status === "running")
    .map((b) => b.id);
  if (!Number.isInteger(epoch)) return toast("页面状态缺少演练版本号，请先刷新", "err");
  if (!targetIds.length) return toast("当前没有在跑构建可走完", "err");
  clearWalkResult();
  setBusy(1);
  try {
    const { response, body } = await api("/api/walk", {
      method: "POST",
      body: JSON.stringify({ epoch, build_ids: targetIds }),
    });
    if (response.ok && body.ok) {
      render(body.state);
      renderWalkResult(body.walk);
      const n = (body.walk && body.walk.completed ? body.walk.completed.length : 0);
      toast(`一键走完完成：本次确认完工 ${n} 个构建，资源已归还。`, "ok");
    } else {
      if (body.state) render(body.state);
      renderWalkAbort(body.error || `请求失败（HTTP ${response.status}）`);
      toast(body.error || "演练中止", "err");
    }
  } catch (err) {
    renderWalkAbort("网络错误：" + err.message);
    toast("网络错误：" + err.message, "err");
  } finally {
    setBusy(-1);
  }
});

$("#finish-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const build_id = Number.parseInt(form.build_id.value, 10);
  if (!Number.isFinite(build_id)) return toast("请选择构建", "err");
  submitForm(
    form,
    `/api/builds/${build_id}/finish`,
    () => ({}),
    () => "构建完工，资源已全数归还。"
  );
});

$("#refresh-btn").addEventListener("click", () => refresh({ quiet: false }));

$("#reset-btn").addEventListener("click", async () => {
  setBusy(1);
  try {
    const { response, body } = await api("/api/demo/reset", {
      method: "POST",
      body: "{}",
    });
    if (response.ok && body.ok) {
      render(body.state);
      clearWalkResult();
      toast("已重载样例。", "ok");
    } else {
      toast(body.error || "重载失败", "err");
    }
  } finally {
    setBusy(-1);
  }
});

/* Cross-tab consistency: poll while visible, refresh on focus. */
function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.visibilityState === "visible" && busy === 0) refresh();
  }, 2500);
}
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});
window.addEventListener("focus", () => refresh());
window.addEventListener("storage", () => refresh());

startPolling();
refresh({ quiet: false });
