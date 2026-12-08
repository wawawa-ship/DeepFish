/* ==========================================================================
   DeepFish  —  主逻辑
   ========================================================================== */
(function () {
  "use strict";

  var AppVersion = "1.25.31";
  window.APP_VERSION = AppVersion;

  var $ = function (id) { return document.getElementById(id); };
  var state = null;
  var settings = null;

  var streaming = false;
  var controller = null;
  var lastUserText = "";
  var autoScroll = true;
  var $messages = $("messages");
  var $chat = $("chat");
  var $input = $("input");
  var $sendBtn = $("btnSend");
  var $stopBtn = $("btnStop");

  /* ==================================================================
     基础工具
     ================================================================== */
  function pad2(n) { return n < 10 ? "0" + n : "" + n; }

  function clockText(ts) {
    var d = new Date(ts || Date.now());
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function dayLabel(ts) {
    var now = new Date();
    var d = new Date(ts);
    var t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var t1 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var diff = Math.round((t0 - t1) / 86400000);
    if (diff <= 0) return "今天";
    if (diff === 1) return "昨天";
    if (diff < 7) return diff + " 天前";
    return (d.getMonth() + 1) + "月" + d.getDate() + "日";
  }

  function esc(s) { return MD.escape(s); }

  function trimTitle(text) {
    var t = String(text || "").replace(/\s+/g, " ").trim();
    if (!t) return "新对话";
    return t.length > 24 ? t.slice(0, 24) + "…" : t;
  }

  /* 把 Markdown 去掉，得到用于列表预览的纯文本 */
  function plainPreview(text) {
    var t = String(text || "");
    if (!t) return "";
    t = t.replace(/```[\s\S]*?(```|$)/g, " [代码] ");
    t = t.replace(/`([^`]*)`/g, "$1");
    t = t.replace(/^#{1,6}\s+/gm, "");
    t = t.replace(/\*\*([^*]*)\*\*/g, "$1");
    t = t.replace(/__([^_]*)__/g, "$1");
    t = t.replace(/~~([^~]*)~~/g, "$1");
    t = t.replace(/(^|\s)\*([^*\n]+)\*/g, "$1$2");
    t = t.replace(/^\s*[-*+]\s+/gm, "");
    t = t.replace(/^\s*\d+[.)]\s+/gm, "");
    t = t.replace(/^\s*>\s?/gm, "");
    t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    t = t.replace(/\s+/g, " ").trim();
    return t;
  }

  /* ==================================================================
     角色（每个对话独立）
     ================================================================== */
  var DEFAULT_AVATAR = "icons/avatar-256.png";
  var DEFAULT_NAME = "DeepFish";

  function personaOf(session) {
    var d = (settings && settings.defaultPersona) || {};
    if (!session) {
      return {
        name: String(d.name || DEFAULT_NAME).trim() || DEFAULT_NAME,
        prompt: typeof d.prompt === "string" ? d.prompt : "",
        avatar: d.avatar || ""
      };
    }
    var p = session.persona || {};
    return {
      name: String(p.name || d.name || DEFAULT_NAME).trim() || DEFAULT_NAME,
      prompt: typeof p.prompt === "string" ? p.prompt : "",
      // 和名字一样：会话没单独设头像时，继承默认角色的头像
      avatar: p.avatar || d.avatar || ""
    };
  }

  function avatarOf(p) {
    return (p && p.avatar) || DEFAULT_AVATAR;
  }

  /* 当前编辑目标：有会话就改会话，没有会话就改"新对话默认角色" */
  function personaTarget() {
    var s = getSession();
    if (s) {
      if (!s.persona) s.persona = { name: "", prompt: "", avatar: "" };
      return { session: s, persona: personaOf(s), isDefault: false };
    }
    return { session: null, persona: personaOf(null), isDefault: true };
  }

  /* ==================================================================
     用量与费用（官方价格，单位：元 / 百万 tokens）
     ================================================================== */
  var PRICING = {
    "deepseek-flash": {
      hit: { off: 0.02, peak: 0.04 },
      miss: { off: 1, peak: 2 },
      out: { off: 4, peak: 8 }
    },
    "deepseek-v4-pro": {
      hit: { off: 0.15, peak: 0.30 },
      miss: { off: 4.5, peak: 9 },
      out: { off: 13.5, peak: 27 }
    }
  };
  var DEFAULT_PRICE = PRICING["deepseek-flash"];
  var TOOL_PRICE = 0.005; // 每次搜索 / 抓取（5 元 / 1000 次）

  /* 高峰：北京时间周一至周五 9:00-12:00、14:00-18:00 */
  function isPeakTime(when) {
    var t = when ? new Date(when) : new Date();
    var utc = t.getTime() + t.getTimezoneOffset() * 60000;
    var bj = new Date(utc + 8 * 3600000);
    var day = bj.getDay();
    if (day === 0 || day === 6) return false;
    var h = bj.getHours();
    return (h >= 9 && h < 12) || (h >= 14 && h < 18);
  }

  function computeCost(model, usage, when) {
    var p = PRICING[model] || DEFAULT_PRICE;
    var peak = isPeakTime(when);
    var hit = usage.prompt_cache_hit_tokens || 0;
    var miss = usage.prompt_cache_miss_tokens;
    if (miss === undefined || miss === null) {
      miss = Math.max(0, (usage.prompt_tokens || 0) - hit);
    }
    var out = usage.completion_tokens || 0;

    var tools = usage.server_tool_use || {};
    var searches = (tools.tool_search || 0) + (tools.tool_image_search || 0);
    var fetches = tools.tool_fetch || 0;

    var cny =
      (hit / 1e6) * (peak ? p.hit.peak : p.hit.off) +
      (miss / 1e6) * (peak ? p.miss.peak : p.miss.off) +
      (out / 1e6) * (peak ? p.out.peak : p.out.off) +
      (searches + fetches) * TOOL_PRICE;

    return {
      cny: cny,
      peak: peak,
      hit: hit,
      miss: miss,
      out: out,
      searches: searches,
      fetches: fetches
    };
  }

  function fmtCny(v) {
    if (!v || isNaN(v)) return "¥0";
    if (v < 0.0001) return "¥" + v.toFixed(5);
    if (v < 0.01) return "¥" + v.toFixed(4);
    if (v < 1) return "¥" + v.toFixed(3);
    return "¥" + v.toFixed(2);
  }

  function fmtNum(n) {
    n = n || 0;
    return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function isNative() {
    return !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" &&
      window.Capacitor.isNativePlatform());
  }

  /* ==================================================================
     Toast / Modal
     ================================================================== */
  var toastTimer = null;
  function toast(msg, ms) {
    var el = $("toast");
    el.textContent = msg;
    el.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("show"); }, ms || 2200);
  }

  var modalResolve = null;

  function openModal(opts) {
    var root = $("modal");
    var card = root.querySelector(".modal-card");
    $("modalTitle").textContent = opts.title || "";
    $("modalMsg").textContent = opts.message || "";

    var oldInput = card.querySelector(".modal-input");
    if (oldInput) oldInput.parentNode.removeChild(oldInput);

    var inputEl = null;
    if (opts.input) {
      inputEl = document.createElement("input");
      inputEl.type = "text";
      inputEl.className = "modal-input";
      inputEl.value = opts.value || "";
      inputEl.placeholder = opts.placeholder || "";
      inputEl.style.cssText =
        "width:100%;margin:0 0 16px;padding:10px 12px;border-radius:11px;" +
        "border:1px solid var(--line);background:var(--panel-2);color:var(--text);" +
        "font-size:14px;font-family:inherit;outline:none;";
      $("modalMsg").parentNode.insertBefore(inputEl, $("modalMsg").nextSibling);
    }

    $("modalOk").textContent = opts.okText || "确定";
    $("modalCancel").textContent = opts.cancelText || "取消";
    $("modalCancel").style.display = opts.hideCancel ? "none" : "";

    root.hidden = false;
    void root.offsetWidth;
    root.classList.add("show");

    return new Promise(function (resolve) {
      modalResolve = resolve;
      function cleanup(val) {
        root.classList.remove("show");
        setTimeout(function () { root.hidden = true; }, 200);
        modalResolve = null;
        resolve(val);
      }
      $("modalOk").onclick = function () {
        cleanup(inputEl ? inputEl.value : true);
      };
      $("modalCancel").onclick = function () { cleanup(null); };
      root.onclick = function (e) { if (e.target === root) cleanup(null); };
      if (inputEl) setTimeout(function () { inputEl.focus(); }, 220);
    });
  }

  function confirmDialog(title, message, okText) {
    return openModal({ title: title, message: message, okText: okText || "确定" });
  }

  /* 带输入框的弹窗：用于修改已发送的内容 */
  function openInputModal(title, value, message) {
    return openModal({
      title: title,
      message: message || "",
      input: true,
      value: value || "",
      okText: "保存",
      cancelText: "取消"
    });
  }

  /* ==================================================================
     外观
     ================================================================== */
  var mediaDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  function effectiveTheme() {
    if (settings.theme === "light") return "light";
    if (settings.theme === "dark") return "dark";
    return mediaDark && mediaDark.matches ? "dark" : "light";
  }

  function applyTheme() {
    var t = effectiveTheme();
    document.documentElement.setAttribute("data-theme", t);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "dark" ? "#0b1220" : "#f3f6fc");
  }

  function applyFont() {
    var map = { small: "14px", normal: "15px", large: "16.5px" };
    var key = (settings && settings.fontSize) || "normal";
    document.documentElement.style.setProperty("--fs", map[key] || "15px");
  }

  function updateViewport() {
    var dh = document.documentElement.clientHeight;
    var ih = window.innerHeight;
    var vv = (window.visualViewport && window.visualViewport.height) || 0;

    var h = dh || ih || 640;
    // 软键盘弹起时 visualViewport 更准确
    if (vv > 200 && vv < h - 60) h = vv;
    if (!h || h < 200) h = 640;

    document.documentElement.style.setProperty("--app-h", Math.round(h) + "px");
  }

  /* ==================================================================
     会话
     ================================================================== */
  function getSession() {
    if (!state.activeId) return null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === state.activeId) return state.sessions[i];
    }
    return null;
  }

  function createSession() {
    var d = settings.defaultPersona || {};
    var dc = settings.defaultChat || {};
    var s = {
      id: Store.uid("s"),
      title: "新对话",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pinned: false,
      // 新对话从"默认角色"继承一份独立副本
      persona: {
        name: String(d.name || DEFAULT_NAME).trim() || DEFAULT_NAME,
        prompt: d.prompt || "",
        avatar: d.avatar || ""
      },
      chat: {
        thinking: !!dc.thinking,
        webSearch: !!dc.webSearch,
        // 新对话继承设置里的「默认模型」（以前写死空串，导致永远走 flash）
        model: settings.model || "deepseek-flash"
      },
      background: "",
      messages: []
    };
    state.sessions.unshift(s);
    state.activeId = s.id;
    return s;
  }

  function sortedSessions() {
    return state.sessions.slice().sort(function (a, b) {
      if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  /* ==================================================================
     渲染：消息
     ================================================================== */
  function msgHeadHtml(role, msg) {
    if (role === "user") return "";
    var p = personaOf(getSession());
    return '<div class="msg-head">' +
      '<img src="' + esc(avatarOf(p)) + '" alt="">' +
      '<span class="who">' + esc(p.name) + '</span>' +
      '<span class="meta">' + clockText(msg.createdAt) + "</span>" +
      "</div>";
  }

  var ICON_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 011-1h10"/></svg>';
  var ICON_RETRY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 11-3.2-6.9M21 3v6h-6"/></svg>';
  var ICON_SPEAK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 010 7M18.5 5.5a9 9 0 010 13"/></svg>';
  var ICON_DEL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>';
  var ICON_EDIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L18 10a2.8 2.8 0 10-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';
  var ICON_STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.5l2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4L4.2 10.2l5.4-.8z"/></svg>';
  var ICON_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6l-1 6 3 3v2h-4.5V21l-.5 1-.5-1v-6H7v-2l3-3z"/></svg>';

  function iconAct(act, turnId, icon, label, side) {
    return '<button class="act" type="button" data-act="' + act + '" data-turn="' + turnId +
      '" data-side="' + (side || "") + '" aria-label="' + label + '" title="' + label + '">' +
      icon + "</button>";
  }

  /* 变体切换：‹ 2/6 › */
  function variantNavHtml(turnId, side, index, total) {
    return '<div class="vnav">' +
      '<button type="button" class="vbtn" data-act="vprev" data-side="' + side +
      '" data-turn="' + turnId + '"' + (index <= 0 ? " disabled" : "") + ' aria-label="上一个版本">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg></button>' +
      '<span class="vnum">' + (index + 1) + "/" + total + "</span>" +
      '<button type="button" class="vbtn" data-act="vnext" data-side="' + side +
      '" data-turn="' + turnId + '"' + (index >= total - 1 ? " disabled" : "") + ' aria-label="下一个版本">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button>' +
      "</div>";
  }

  function userActionBtns(turn) {
    var id = turn.id;
    var html = "";
    html += iconAct("copy", id, ICON_COPY, "复制", "user");
    html += iconAct("editmsg", id, ICON_EDIT, "修改这句话", "user");
    html += starBtn(turn, "user", turn.activeEdit, null, getSession());
    html += iconAct("del", id, ICON_DEL, "删除", "user");
    return html;
  }

  function assistantActionBtns(turn, reply) {
    var id = turn.id;
    var html = "";
    html += iconAct("copy", id, ICON_COPY, "复制", "ai");
    html += iconAct("retry", id, ICON_RETRY, "重新生成", "ai");
    html += iconAct("speak", id, ICON_SPEAK, "朗读", "ai");
    var edit = turn.edits[turn.activeEdit] || turn.edits[0];
    html += starBtn(turn, "ai", turn.activeEdit, edit ? edit.activeReply : 0, getSession());
    if (reply && reply.cost) {
      html += '<button class="act usage-btn" type="button" data-act="usage" data-side="ai"' +
        ' data-turn="' + id + '" data-reply="' + reply.id + '" aria-label="查看用量">' +
        fmtCny(reply.cost.cny) + "</button>";
    }
    html += iconAct("del", id, ICON_DEL, "删除", "ai");
    return html;
  }

  /* 收藏星标按钮 */
  function starBtn(turn, side, editIndex, replyIndex, session) {
    var on = isFav(session && session.id, turn.id, side, editIndex, replyIndex);
    return '<button class="act' + (on ? " starred" : "") + '" type="button" data-act="star"' +
      ' data-turn="' + turn.id + '" data-side="' + side + '"' +
      ' data-ei="' + editIndex + '" data-ri="' + (replyIndex === null ? "" : replyIndex) + '"' +
      ' aria-label="' + (on ? "取消收藏" : "收藏") + '">' + ICON_STAR + "</button>";
  }

  /* 展开的用量明细 */
  function usageCardHtml(msg) {
    var c = msg.cost;
    if (!c) return "";
    var total = (c.hit || 0) + (c.miss || 0);
    var rate = total > 0 ? Math.round((c.hit || 0) / total * 100) : 0;

    var html = '<div class="usage-card" data-for="' + msg.id + '" hidden>';
    if (msg.model) {
      html += '<div class="usage-row"><span>模型</span><b>' + esc(msg.model) + "</b></div>";
    }
    html += '<div class="usage-row"><span>输入</span><b>' + fmtNum(total) + " tokens</b></div>";
    // 缓存命中始终显示（为 0 时也显示 0%），避免看起来像功能坏了
    html += '<div class="usage-row dim"><span>其中缓存命中</span><b>' +
      fmtNum(c.hit || 0) + "（" + rate + "%）</b></div>";
    html += '<div class="usage-row"><span>输出</span><b>' + fmtNum(c.out) + " tokens</b></div>";
    if (c.searches) {
      html += '<div class="usage-row"><span>联网搜索</span><b>' + c.searches + " 次</b></div>";
    }
    if (c.fetches) {
      html += '<div class="usage-row"><span>网页抓取</span><b>' + c.fetches + " 次</b></div>";
    }
    html += '<div class="usage-row total"><span>本次费用</span><b>' + fmtCny(c.cny) + "</b></div>";
    html += '<div class="usage-note">' + (c.peak ? "高峰时段" : "空闲时段") + "计价 · 按官方价格估算</div>";
    html += "</div>";
    return html;
  }

  /* 消息里的图片 / 文件 / 参考来源 */
  function attachHtml(msg) {
    var html = "";
    var imgs = msg.images || [];
    var files = msg.files || [];
    if (imgs.length) {
      var sizes = msg.imageSizes || [];
      html += '<div class="msg-images">';
      for (var i = 0; i < imgs.length; i++) {
        var sz = sizes[i] || {};
        var tallCls = (sz.w && sz.h && sz.h > sz.w * 2.2) ? " tall" : "";
        html += '<img src="' + esc(imgs[i]) + '" class="msg-img' + tallCls +
          '" data-img="' + esc(imgs[i]) + '" alt="">';
      }
      html += "</div>";
    }
    if (files.length) {
      html += '<div class="msg-files">';
      for (var k = 0; k < files.length; k++) {
        html += '<div class="msg-file"><svg viewBox="0 0 24 24" aria-hidden="true">' +
          '<path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/>' +
          '<path d="M14 3v5h5"/></svg><span>' + esc(files[k].name || "文件") + "</span></div>";
      }
      html += "</div>";
    }
    return html;
  }

  function sourcesHtml(msg) {
    var list = msg.citations || [];
    if (!list.length) return "";
    var html = '<div class="sources"><div class="sources-title">参考来源</div>';
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (!c || !c.url) continue;
      html += '<a class="source" href="' + esc(c.url) + '" target="_blank" rel="noopener noreferrer">' +
        "<b>" + (i + 1) + "</b><span>" + esc(c.title || c.url) + "</span></a>";
    }
    return html + "</div>";
  }

  function reasoningHtml(msg) {
    if (!msg.reasoning) return "";
    return '<div class="reasoning" data-reasoning="' + msg.id + '">' +
      '<button class="reasoning-head" type="button">' +
      '<svg class="spark" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>' +
      "<span>深度思考</span>" +
      '<svg class="arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>' +
      "</button>" +
      '<div class="reasoning-body">' + esc(msg.reasoning) + "</div>" +
      "</div>";
  }

  function userNode(turn) {
    // 兜底：万一有结构不完整的回合（老数据 / 导入异常），不要整页崩掉
    if (!turn || !Array.isArray(turn.edits) || !turn.edits.length) {
      var empty = document.createElement("div");
      empty.className = "msg user";
      if (turn) empty.setAttribute("data-turn", turn.id);
      empty.innerHTML = '<div class="bubble"></div>';
      return empty;
    }

    var edit = turn.edits[turn.activeEdit] || turn.edits[0];
    if (!edit) edit = { text: "", images: [], files: [] };

    var node = document.createElement("div");
    node.className = "msg user";
    node.setAttribute("data-turn", turn.id);

    var html = '<div class="bubble">' + attachHtml(edit) +
      (edit.text ? esc(edit.text) : "") + "</div>";

    html += '<div class="actions">';
    if (turn.edits.length > 1) {
      html += variantNavHtml(turn.id, "user", turn.activeEdit, turn.edits.length);
    }
    html += userActionBtns(turn);
    html += "</div>";

    node.innerHTML = html;
    return node;
  }

  function aiNode(turn, reply, opts) {
    var node = document.createElement("div");
    node.className = "msg ai";
    node.setAttribute("data-turn", turn.id);
    node.setAttribute("data-reply", reply.id);

    var streaming = !!(opts && opts.streaming);
    var html = msgHeadHtml("assistant", reply) + reasoningHtml(reply);

    if (reply.error) {
      html += '<div class="bubble"><div class="msg-error">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/>' +
        '<path d="M12 8v5M12 16.2v.1"/></svg><div>' + esc(reply.content) + "</div></div></div>";
    } else if (streaming) {
      html += '<div class="bubble"></div>';
    } else {
      var body = reply.content || "";
    // 模型可能把内容全塞进思考里，正文为空；这里给个占位，别让气泡空着
    if (!body && reply.reasoning) {
      body = "（这条回复没有正文，内容都在思考里）";
    } else if (!body && !reply.error) {
      body = "（模型这次没有输出内容）";
    }
      if (body.length > 8000) {
        html += '<div class="bubble"><div class="stream-text">' + esc(body) + "</div>" +
          '<div class="long-note">内容较长（' + fmtNum(body.length) + " 字），已用纯文本显示以保持流畅</div></div>";
      } else {
        html += '<div class="bubble"><div class="md">' + MD.render(body) + "</div></div>";
      }
      html += sourcesHtml(reply);
    }

    if (!streaming) {
      var edit = turn.edits[turn.activeEdit] || turn.edits[0];
      html += '<div class="actions">';
      if (edit && edit.replies.length > 1) {
        html += variantNavHtml(turn.id, "ai", edit.activeReply, edit.replies.length);
      }
      html += assistantActionBtns(turn, reply);
      html += "</div>";
      html += usageCardHtml(reply);
    }
    node.innerHTML = html;
    return node;
  }

  /* 一个回合 = 用户气泡 + 该输入下当前选中的模型回复 */
  function turnNode(turn, opts) {
    var box = document.createElement("div");
    box.className = "turn-block";
    box.setAttribute("data-turn", turn.id);
    box.appendChild(userNode(turn));

    var edit = turn.edits[turn.activeEdit] || turn.edits[0];
    var reply = edit && (edit.replies[edit.activeReply] || edit.replies[0]);
    // 注意：即使 reply.content 为空也要渲染，否则整条消息会“消失”
    if (reply) {
      box.appendChild(aiNode(turn, reply, opts));
    }
    return box;
  }

  var WELCOME_LINES = [
    "你好，我能帮什么忙吗？",
    "欢迎回来，想从哪里开始？",
    "你好，让我们开始聊天吧",
    "欢迎回来，随时开始吧"
  ];

  function welcomeHtml() {
    var p = personaOf(getSession());
    var line = WELCOME_LINES[Math.floor(Math.random() * WELCOME_LINES.length)];
    var html = '<div class="welcome">' +
      '<img class="welcome-avatar" src="' + esc(avatarOf(p)) + '" alt="">' +
      "<h2>" + line + "</h2>";

    if (!settings.apiKey) {
      html += '<button class="setup-tip" type="button" id="setupKey">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/>' +
        '<path d="M11 12l8-8M17 3l4 4M14 6l4 4"/></svg>' +
        "<span>先填写 API Key 才能开始对话</span>" +
        '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>' +
        "</button>";
    }
    html += "</div>";
    return html;
  }

  /* 应用当前对话的背景图 */
  function applyChatBackground(session) {
    var bg = (session && session.background) || "";
    if (bg) {
      $chat.classList.add("has-bg");
      $chat.style.setProperty("--bg-img", 'url("' + bg + '")');
    } else {
      $chat.classList.remove("has-bg");
      $chat.style.removeProperty("--bg-img");
    }
  }

  /* ==================================================================
     长对话分页渲染
     一次只渲染最后 PAGE_SIZE 条，往上滚再按页加，避免几百条消息
     同时解析 Markdown 把低端机卡死。
     ================================================================== */
  var PAGE_SIZE = 30;
  /* 当前渲染的是 [viewStart, viewEnd) 这一段。
     默认在末尾，跳转到旧消息时直接渲染那一条附近的一段（而不是从末尾往上堆）。 */
  var viewStart = 0;
  var viewEnd = 0;
  var loadingOlder = false;

  function renderMessages(focusTurnId) {
    var s = getSession();
    applyChatBackground(s);

    if (!s) {
      $messages.innerHTML = welcomeHtml();
      viewStart = viewEnd = 0;
      return;
    }

    var vis = Store.visibleTurns(s);
    if (!vis.length) {
      $messages.innerHTML = welcomeHtml();
      viewStart = viewEnd = 0;
      return;
    }

    // 跳转场景：直接渲染目标那一段，避免「先渲染尾部再重排」造成的闪烁
    if (focusTurnId) {
      var pos = -1;
      for (var i = 0; i < vis.length; i++) {
        if (vis[i].id === focusTurnId) { pos = i; break; }
      }
      if (pos >= 0) {
        var st = Math.max(0, pos - Math.floor(PAGE_SIZE / 2));
        var en = Math.min(vis.length, st + PAGE_SIZE);
        if (en - st < PAGE_SIZE) st = Math.max(0, en - PAGE_SIZE);
        renderWindow(st, en);
        return;
      }
    }

    // 默认停在最新一段
    renderWindow(Math.max(0, vis.length - PAGE_SIZE), vis.length);
  }

  function loadMoreEl(dir, remain) {
    var wrap = document.createElement("div");
    wrap.className = "load-more-wrap";
    wrap.innerHTML = '<button type="button" class="load-more" data-more="' + dir + '">' +
      (dir === "earlier"
        ? "加载更早的 " + Math.min(PAGE_SIZE, remain) + " 条 · 还剩 " + remain + " 条"
        : "加载更晚的 " + Math.min(PAGE_SIZE, remain) + " 条 · 还剩 " + remain + " 条") +
      "</button>";
    return wrap;
  }

  /* 渲染任意区间 [start, end)，两头带「加载更早 / 更晚」 */
  function renderWindow(start, end) {
    var s = getSession();
    if (!s) return;

    var vis = Store.visibleTurns(s);
    var total = vis.length;

    start = Math.max(0, Math.min(start, total));
    end = Math.max(start, Math.min(end, total));

    viewStart = start;
    viewEnd = end;

    // 先在离屏片段里全部建好，再一次性替换（避免中途出现空白帧）
    var frag = document.createDocumentFragment();
    if (start > 0) frag.appendChild(loadMoreEl("earlier", start));

    for (var i = start; i < end; i++) frag.appendChild(turnNode(vis[i]));

    if (end < total) frag.appendChild(loadMoreEl("later", total - end));

    if ($messages.replaceChildren) {
      $messages.replaceChildren(frag);
    } else {
      $messages.innerHTML = "";
      $messages.appendChild(frag);
    }
  }

  function loadOlder() {
    if (loadingOlder || !getSession() || viewStart <= 0) return;
    loadingOlder = true;

    var s = getSession();
    var vis = Store.visibleTurns(s);
    var newStart = Math.max(0, viewStart - PAGE_SIZE);

    var beforeH = $chat.scrollHeight;
    var beforeTop = $chat.scrollTop;

    var frag = document.createDocumentFragment();
    for (var i = newStart; i < viewStart; i++) frag.appendChild(turnNode(vis[i]));

    var topWrap = $messages.querySelector('[data-more="earlier"]');
    if (topWrap && topWrap.parentNode) topWrap.parentNode.removeChild(topWrap);

    if (newStart > 0) {
      var w = loadMoreEl("earlier", newStart);
      $messages.insertBefore(w, $messages.firstChild);
      $messages.insertBefore(frag, w.nextSibling);
    } else {
      $messages.insertBefore(frag, $messages.firstChild);
    }

    viewStart = newStart;
    $chat.scrollTop = beforeTop + ($chat.scrollHeight - beforeH);

    loadingOlder = false;
  }

  function loadNewer() {
    var s = getSession();
    if (!s) return;

    var vis = Store.visibleTurns(s);
    var total = vis.length;
    if (viewEnd >= total) return;

    var newEnd = Math.min(total, viewEnd + PAGE_SIZE);

    var frag = document.createDocumentFragment();
    for (var i = viewEnd; i < newEnd; i++) frag.appendChild(turnNode(vis[i]));

    var botWrap = $messages.querySelector('[data-more="later"]');
    if (botWrap && botWrap.parentNode) botWrap.parentNode.removeChild(botWrap);

    $messages.appendChild(frag);
    viewEnd = newEnd;

    if (viewEnd < total) $messages.appendChild(loadMoreEl("later", total - viewEnd));
  }

  function modelLabel(s) {
    var chat = (s && s.chat) || {};
    var model = API.modelOf(s, settings);
    if (model === "deepseek-v4-pro") return "V4 Pro";
    if (chat.thinking && chat.webSearch) return "思考 + 搜索";
    if (chat.thinking) return "深度思考";
    if (chat.webSearch) return "联网搜索";
    return "快速回答";
  }

  function renderTopbar() {
    var s = getSession();
    var p = personaOf(s);
    $("chatTitle").textContent = s ? s.title : "新对话";
    $("personaNameTop").textContent = p.name;
    $("topAvatar").src = avatarOf(p);
    $("brandAvatar").src = avatarOf(p);
    $("modelName").textContent = modelLabel(s);
    $("brandSub").textContent = "DeepSeek 手机助手";
    $("btnAutoRead").setAttribute("aria-pressed", settings.autoRead ? "true" : "false");
    syncComposerState();
  }

  /* ==================================================================
     渲染：会话抽屉
     ================================================================== */
  /* 批量管理模式 */
  var bulkMode = false;
  var bulkSelected = {};

  function bulkCount() {
    var n = 0;
    for (var k in bulkSelected) if (bulkSelected[k]) n++;
    return n;
  }

  function setBulkMode(on) {
    bulkMode = !!on;
    bulkSelected = {};
    var bar = $("bulkBar");
    if (bar) bar.hidden = !bulkMode;
    renderDrawer();
  }

  function updateBulkBar() {
    var bar = $("bulkBar");
    if (!bar) return;
    var n = bulkCount();
    var btns = bar.querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) btns[i].disabled = n === 0;
  }

  function sessRow(s) {
    var active = s.id === state.activeId ? " active" : "";
    var picked = bulkMode && bulkSelected[s.id] ? " on" : "";
    var bulkCls = bulkMode ? " bulk" : "";

    var visList = Store.visibleTurns(s);
    var lastTurn = visList.length ? visList[visList.length - 1] : null;
    var lastEdit = lastTurn && lastTurn.edits
      ? (lastTurn.edits[lastTurn.activeEdit] || lastTurn.edits[0]) : null;
    var lastRep = lastEdit && lastEdit.replies
      ? (lastEdit.replies[lastEdit.activeReply] || lastEdit.replies[0]) : null;
    var lastText = (lastRep && lastRep.content) || (lastEdit && lastEdit.text) || "";
    var sub = lastText ? plainPreview(String(lastText).slice(0, 3000)).slice(0, 40) : "空对话";
    var sp = personaOf(s);

    var html = '<div class="sess' + active + picked + bulkCls + '" data-sid="' + s.id + '">';
    if (bulkMode) html += '<span class="sess-check"></span>';
    html += '<img class="sess-avatar" src="' + esc(avatarOf(sp)) + '" alt="">' +
      '<div class="sess-main"><div class="sess-title">' + esc(s.title) + "</div>" +
      '<div class="sess-sub">' + esc(sub) + "</div></div>";

    if (!bulkMode) {
      html += '<button class="sess-pin' + (s.pinned ? " on" : "") + '" type="button" data-pin="' + s.id +
        '" aria-label="' + (s.pinned ? "取消置顶" : "置顶") + '">' + ICON_PIN + "</button>" +
        '<button class="sess-del" type="button" data-del="' + s.id + '" aria-label="删除对话">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>' +
        "</button>";
    }

    return html + "</div>";
  }

  function renderDrawer() {
    var list = $("sessionList");
    var arr = sortedSessions();

    var bar = $("bulkBar");
    if (bar) bar.hidden = !bulkMode;

    if (!arr.length) {
      list.innerHTML = '<div class="empty-tip">还没有对话记录<br>点击右上角 + 开始新对话</div>';
      updateBulkBar();
      return;
    }

    var pinned = [];
    var normal = [];
    for (var i = 0; i < arr.length; i++) {
      (arr[i].pinned ? pinned : normal).push(arr[i]);
    }

    var html = "";

    // 置顶区（没人置顶时整段不出现）
    if (pinned.length) {
      html += '<div class="sess-group">置顶</div>';
      for (var p = 0; p < pinned.length; p++) html += sessRow(pinned[p]);
      if (normal.length) html += '<div class="sess-divider"></div>';
    }

    var lastGroup = "";
    for (var j = 0; j < normal.length; j++) {
      var s = normal[j];
      var g = dayLabel(s.updatedAt);
      if (g !== lastGroup) {
        html += '<div class="sess-group">' + esc(g) + "</div>";
        lastGroup = g;
      }
      html += sessRow(s);
    }

    list.innerHTML = html;
    updateBulkBar();
  }

  /* ==================================================================
     抽屉 / 设置 开关
     ================================================================== */
  function openDrawer() {
    renderDrawer();
    $("scrim").hidden = false;
    void $("scrim").offsetWidth;
    $("scrim").classList.add("show");
    $("drawer").classList.add("open");
    $("drawer").setAttribute("aria-hidden", "false");
  }

  function closeDrawer() {
    $("scrim").classList.remove("show");
    $("drawer").classList.remove("open");
    $("drawer").setAttribute("aria-hidden", "true");
    setTimeout(function () { $("scrim").hidden = true; }, 260);
  }

  function syncSettingsUI() {
    var dp = settings.defaultPersona || {};
    $("setApiKey").value = settings.apiKey || "";
    $("setBaseUrl").value = settings.baseUrl || "";
    $("setDefName").value = dp.name || "";
    $("setSystem").value = dp.prompt || "";
    var budget = parseInt(settings.contextBudget, 10) || 120000;
    $("setCtx").value = Math.round(budget / 10000);
    $("ctxVal").textContent = Math.round(budget / 10000);
    $("setTemp").value = settings.temperature;
    $("tempVal").textContent = Number(settings.temperature).toFixed(1);
    $("setMax").value = settings.maxTokens || 0;
    $("maxVal").textContent = settings.maxTokens > 0 ? settings.maxTokens : "不限";
    $("setAutoSnap").checked = !!settings.autoSnapshot;
    $("setAutoMemory").checked = settings.autoMemory !== false;
    $("setClock").checked = !!settings.showClock;
    $("appVer").textContent = "v" + AppVersion;

    markSeg($("setModel"), settings.model);
    markSeg($("setTheme"), settings.theme);
    markSeg($("setFont"), settings.fontSize);

    var st = Store.stats();
    $("statSessions").textContent = st.sessions;
    $("statMessages").textContent = st.messages;
    $("statSize").textContent = st.bytes > 1024 * 1024
      ? (st.bytes / 1048576).toFixed(1) + " MB"
      : Math.max(1, Math.round(st.bytes / 1024)) + " KB";
  }

  function markSeg(container, value) {
    var btns = container.querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      var on = btns[i].getAttribute("data-v") === value;
      btns[i].classList.toggle("on", on);
    }
  }

  function openSettings() {
    syncSettingsUI();
    $("settingsSheet").classList.add("open");
    $("settingsSheet").setAttribute("aria-hidden", "false");
  }

  function closeSettings() {
    $("settingsSheet").classList.remove("open");
    $("settingsSheet").setAttribute("aria-hidden", "true");
    renderTopbar();
    renderMessagesMeta();
  }

  function renderMessagesMeta() {
    // 模型名可能变了，刷新顶栏与欢迎页提示
    renderTopbar();
    var s = getSession();
    if (!s || !Store.visibleTurns(s).length) {
      $messages.innerHTML = welcomeHtml();
    }
  }

  /* ==================================================================
     滚动
     ================================================================== */
  function nearBottom() {
    return $chat.scrollHeight - $chat.scrollTop - $chat.clientHeight < 120;
  }

  /* 记录「这次滚动是程序滚的」，避免把它误判成用户操作 */
  var progScrollAt = 0;
  var userTouching = false;

  function markProgScroll() {
    progScrollAt = Date.now();
  }

  function scrollToBottom(smooth, force) {
    // 手指按在消息区时，绝不抢滚动（除非调用方明确要求强制）
    if (!force && userTouching) return;

    if (smooth === false) {
      $chat.scrollTop = $chat.scrollHeight;
      markProgScroll();
      return;
    }
    try {
      $chat.scrollTo({ top: $chat.scrollHeight, behavior: "smooth" });
    } catch (e) {
      $chat.scrollTop = $chat.scrollHeight;
    }
    markProgScroll();
  }

  /* 进对话 / 切换对话时直接停在最新一条，不用手动往下滑 */
  function snapToBottom() {
    function go() {
      if (!autoScroll) return;
      if (userTouching) return;
      $chat.scrollTop = $chat.scrollHeight;
      markProgScroll();
    }
    go();
    requestAnimationFrame(go);
    setTimeout(go, 60);
    setTimeout(go, 220);
  }

  var scrollRaf = null;
  function onScroll() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(function () {
      scrollRaf = null;
      var nb = nearBottom();
      $("btnScrollBottom").classList.toggle("hidden", nb);

      // 用户手指在屏幕上滑动 → 以他为准，立刻摆脱自动滚动
      if (userTouching) {
        autoScroll = nb;
        return;
      }

      // 刚才是程序滚的，不能拿它反过来覆盖用户的选择
      if (Date.now() - progScrollAt < 150) return;

      autoScroll = nb;
    });
  }

  /* ==================================================================
     发送 / 生成
     ================================================================== */
  function updateSendState() {
    var attached = (pendingAttachments && pendingAttachments.length) || 0;
    var has = $input.value.trim().length > 0 || attached > 0;
    $sendBtn.disabled = !has && !streaming;
    $sendBtn.classList.toggle("hidden", streaming);
    $stopBtn.classList.toggle("hidden", !streaming);
  }

  function setStreaming(v) {
    streaming = v;
    updateSendState();
  }

  function autoResize() {
    $input.style.height = "auto";
    var h = Math.min($input.scrollHeight, 132);
    $input.style.height = h + "px";
  }

  function ensureSessionForSend() {
    var s = getSession();
    if (!s) {
      s = createSession();
      // 新会话先不要出现在列表里，等有第一条消息再加
    }
    return s;
  }

  function addMessage(session, msg) {
    session.messages.push(msg);
    session.updatedAt = Date.now();
  }

  /* 正在修改的那一条（null 表示普通发送） */
  var editingTurnId = null;

  function updateEditingHint() {
    var box = $("composerBox");
    var hint = $("composerHint");
    if (!hint) return;

    if (editingTurnId) {
      box.classList.add("editing");
      hint.innerHTML =
        '<span class="hint-text">正在修改已发送的内容</span>' +
        '<button type="button" class="hint-cancel" id="btnCancelEdit">取消修改</button>';
      hint.classList.add("clickable");
    } else {
      box.classList.remove("editing");
      hint.innerHTML = "";
      hint.classList.remove("clickable");
    }
  }

  /* 退出修改模式；clearInput 为 true 时连输入框一起清空 */
  function exitEditing(clearInput) {
    if (!editingTurnId) return false;
    editingTurnId = null;
    if (clearInput) {
      $input.value = "";
      clearAttachments();
      autoResize();
    }
    updateSendState();
    updateEditingHint();
    return true;
  }

  /* 把修改后的内容写成这条输入的一个新版本 */
  function commitEdit(f, text, atts) {
    var s = f.session;
    var turn = f.turn;

    if (turn.edits.length >= 6) {
      toast("同一条输入最多 6 个版本", 2400);
      return;
    }

    // 不再删除后面的对话：它们的 branch 指向旧版本，切换后会自然隐藏
    turn.edits.push({
      id: Store.uid("e"),
      text: text,
      createdAt: Date.now(),
      images: atts.filter(function (a) { return a.type === "image"; }).map(function (a) { return a.dataUrl; }),
      sendImages: collectSendImages(atts),
      sendNote: collectSendNote(atts),
      imageSizes: collectImageSizes(atts),
      files: atts.filter(function (a) { return a.type === "file"; }).map(function (a) { return { name: a.name, text: a.text }; }),
      replies: [{
        id: Store.uid("r"), content: "", reasoning: "",
        model: API.modelOf(s, settings), createdAt: Date.now()
      }],
      activeReply: 0
    });
    turn.activeEdit = turn.edits.length - 1;

    editingTurnId = null;
    $input.value = "";
    clearAttachments();
    autoResize();
    updateSendState();
    updateEditingHint();

    renderMessages();
    renderDrawer();
    Store.save();
    setStreaming(false);
    startGeneration(s, turn.id);
    snapToBottom();
  }


  function openSheet(id) {
    var el = $(id);
    if (!el) return;
    el.classList.add("open");
    el.setAttribute("aria-hidden", "false");
  }

  function closeSheet(id) {
    var el = $(id);
    if (!el) return;
    el.classList.remove("open");
    el.setAttribute("aria-hidden", "true");
  }

  /* ==================================================================
     唱片箱：本地音乐播放器
     ================================================================== */
  var disc = {
    list: [],          // 唱片元数据
    cur: -1,           // 当前索引
    audio: null,       // 全局唯一的 <audio>
    url: null,         // 当前 blob URL
    wasPlaying: false, // 语音输入前是否在播
    loading: false,
    pending: { audioFile: null, cover: null, bg: null, color: "", albumIds: [] },
    recordStream: null,
    recorder: null,
    recordChunks: [],
    recordMode: false,
    mode: "list",     // list 列表 / single 单曲 / shuffle 随机
    albums: [],       // 用户专辑
    context: "all",   // 当前播放列表：all / fav / 专辑 id
    sortDesc: true    // 全部唱片：true 新的在前
  };

  /* 当前播放上下文里的唱片列表 */
  function ctxList() {
    var all = disc.list || [];

    if (disc.context === "fav") {
      return all.filter(function (m) { return m && m.liked; });
    }

    if (disc.context && disc.context !== "all") {
      var alb = null;
      for (var i = 0; i < disc.albums.length; i++) {
        if (disc.albums[i].id === disc.context) { alb = disc.albums[i]; break; }
      }
      if (alb) {
        var ids = alb.discIds || [];
        return all.filter(function (m) {
          return m && ids.indexOf(m.id) !== -1;
        });
      }
    }

    // 全部唱片：按导入时间排序
    var out = all.slice();
    out.sort(function (x, y) {
      var ax = x.createdAt || 0;
      var ay = y.createdAt || 0;
      return disc.sortDesc ? (ay - ax) : (ax - ay);
    });
    return out;
  }

  /* 当前播放的唱片对象 */
  function curDisc() {
    var list = ctxList();
    return list[disc.cur] || null;
  }

  function albumById(id) {
    for (var i = 0; i < disc.albums.length; i++) {
      if (disc.albums[i].id === id) return disc.albums[i];
    }
    return null;
  }

  function builtinAlbums() {
    return [
      { id: "all", name: "全部唱片", builtin: true },
      { id: "fav", name: "我喜欢的唱片", builtin: true }
    ];
  }

  /* 当前上下文的显示名 */
  function ctxName() {
    if (disc.context === "fav") return "我喜欢的唱片";
    if (disc.context && disc.context !== "all") {
      var alb = albumById(disc.context);
      return alb ? alb.name : "全部唱片";
    }
    return "全部唱片";
  }


  var DISC_COVER_DEFAULT = "icons/disc-default.jpg";

  function fmtClock(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }

  function discAudioEl() {
    if (!disc.audio) {
      disc.audio = new Audio();
      disc.audio.preload = "auto";
      disc.audio.setAttribute("playsinline", "");
      disc.audio.addEventListener("timeupdate", onDiscTime);
      disc.audio.addEventListener("loadedmetadata", onDiscTime);
      disc.audio.addEventListener("ended", function () {
        var list = ctxList();
        if (!list.length) { setDiscPlaying(false); return; }

        if (disc.mode === "single") {
          playDisc(disc.cur);                       // 单曲循环
        } else if (disc.mode === "shuffle") {
          playDisc(nextShuffleIndex());
        } else {
          // 列表：到最后一首就停
          if (disc.cur < list.length - 1) playDisc(disc.cur + 1);
          else setDiscPlaying(false);
        }
      });
      disc.audio.addEventListener("error", function () {
        setDiscPlaying(false);
        toast("这个音频播放不了", 2400);
      });
    }
    return disc.audio;
  }

  function onDiscTime() {
    var a = disc.audio;
    if (!a) return;

    var dur = a.duration || 0;
    var cur = a.currentTime || 0;

    var seek = $("discSeek");
    if (seek && dur > 0) seek.value = String(Math.round(cur / dur * 1000));

    var c = $("discCur");
    if (c) c.textContent = fmtClock(cur);
    var d = $("discDur");
    if (d) d.textContent = fmtClock(dur);

    syncLyric(cur);

    // 歌词编辑器开着时，同步它自己的进度条
    if ($("lyricSheet") && $("lyricSheet").classList.contains("open")) {
      syncLePlayer();
    }
  }

  function setDiscPlaying(on) {
    var vinyl = $("discVinyl");
    if (vinyl) {
      // 一旦开始过旋转就一直保留 spinning，暂停只切 paused，
      // 这样唱片不会转回原点
      if (on) vinyl.classList.add("spinning");
      vinyl.classList.toggle("paused", !on);
    }

    var page = $("discPage");
    if (page) page.classList.toggle("playing", !!on);

    var btn = $("btnDiscPlay");
    if (btn) {
      btn.innerHTML = on
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h4.5v14H5zM14.5 5H19v14h-4.5z"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7z"/></svg>';
      btn.setAttribute("aria-label", on ? "暂停" : "播放");
    }
  }

  function releaseDiscUrl() {
    if (disc.url) {
      try { URL.revokeObjectURL(disc.url); } catch (e) { }
      disc.url = null;
    }
  }

  function playDisc(i) {
    var list = ctxList();
    if (!list.length) return;
    if (i < 0) i = 0;
    if (i >= list.length) i = list.length - 1;

    var item = list[i];
    if (!item) return;

    // 换唱片时把角度归正（暂停状态的角度保留是另一回事）
    var vinylEl = $("discVinyl");
    if (vinylEl) {
      vinylEl.classList.remove("spinning", "paused");
    }

    disc.cur = i;
    renderDiscNowPlaying();
    renderDiscList();

    // 换歌时歌词界面要跟着换：重解析歌词 + 刷新顶部歌名作者
    if (lyric.open) {
      openLyric();
    }

    var a = discAudioEl();

    Store.getMusicAudio(item.id).then(function (blob) {
      if (!blob) {
        toast("找不到这个音频文件", 2400);
        return;
      }

      releaseDiscUrl();
      disc.url = URL.createObjectURL(blob);

      a.src = disc.url;
      a.play().then(function () {
        setDiscPlaying(true);
      }).catch(function () {
        setDiscPlaying(false);
        toast("点了播放才能开始（浏览器限制）", 2200);
      });
    });
  }

  function toggleDiscPlay() {
    if (!disc.list.length) {
      toast("唱片箱还是空的，先添加一首吧", 2200);
      return;
    }

    var a = discAudioEl();

    if (disc.cur < 0 || !a.src) {
      playDisc(disc.cur >= 0 ? disc.cur : 0);
      return;
    }

    if (a.paused) {
      a.play().then(function () { setDiscPlaying(true); })
        .catch(function () { toast("播放失败", 2200); });
    } else {
      a.pause();
      setDiscPlaying(false);
    }
  }

  function renderDiscNowPlaying() {
    var item = curDisc();

    var cover = $("discCover");
    if (cover) cover.src = (item && item.cover) || DISC_COVER_DEFAULT;

    var name = $("discSongName");
    if (name) name.textContent = item ? (item.title || "未命名唱片") : "唱片箱";

    var sub = $("discSongSub");
    if (sub) {
      sub.textContent = item
        ? (item.artist ? item.artist : (item.recorded ? "录音" : "本地唱片"))
        : "添加一首歌，或者录一段声音";
    }

    var bg = $("discBg");
    if (bg) {
      var img = item && item.bg;
      if (img) {
        bg.style.backgroundImage = 'url("' + img + '")';
        bg.style.backgroundColor = "";
        bg.classList.remove("solid");
      } else if (item && item.cover) {
        // 没单独设背景：用唱片封面本身做背景，比纯色好看得多
        bg.style.backgroundImage = 'url("' + item.cover + '")';
        bg.style.backgroundColor = item.color || "";
        bg.classList.remove("solid");
      } else {
        // 连封面都没有（默认唱片）→ 用默认素材
        bg.style.backgroundImage = 'url("' + DISC_COVER_DEFAULT + '")';
        bg.style.backgroundColor = (item && item.color) || "";
        bg.classList.remove("solid");
      }
    }

    var btnCover = $("discBtnCover");
    if (btnCover) btnCover.src = (item && item.cover) || DISC_COVER_DEFAULT;

    updateDiscLike();
    renderDiscMode();
  }

  function renderDiscList() {
    var body = $("discListBody");
    if (!body) return;

    var list = ctxList();

    if (!list.length) {
      body.innerHTML = '<div class="empty-tip" style="color:rgba(255,255,255,.5)">还没有唱片<br>点下面的「添加唱片」或「录音」</div>';
      return;
    }

    var html = "";
    list.forEach(function (m, i) {
      html += '<div class="disc-item' + (i === disc.cur ? " on" : "") + '" data-di="' + i + '">' +
        '<img src="' + esc(m.cover || DISC_COVER_DEFAULT) + '" alt="">' +
        '<div class="disc-item-main">' +
        '<div class="disc-item-title">' + esc(m.title || "未命名唱片") + "</div>" +
        '<div class="disc-item-sub">' + (m.recorded ? "录音" : "本地音乐") + "</div>" +
        "</div>" +
        '<button class="disc-item-del" type="button" data-dedit="' + esc(m.id) + '" aria-label="编辑">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L18 10a2.8 2.8 0 10-4-4L4 16z"/></svg>' +
        "</button>" +
        '<button class="disc-item-del" type="button" data-ddel="' + esc(m.id) + '" aria-label="删除">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>' +
        "</button></div>";
    });
    body.innerHTML = html;
  }


  function nextShuffleIndex() {
    var list = ctxList();
    if (list.length < 2) return 0;
    var i = disc.cur;
    var guard = 0;
    while (i === disc.cur && guard++ < 30) {
      i = Math.floor(Math.random() * list.length);
    }
    return i;
  }

  function renderDiscMode() {
    var btn = $("btnDiscMode");
    if (!btn) return;

    var icons = {
      list: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h12l-3-3M20 17H8l3 3"/></svg>',
      single: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 108-8"/><path d="M12 8v5l3 2"/></svg>',
      shuffle: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h4l8 12h4M16 6h4v4M20 18v-4"/><path d="M4 18h4l3-4.5"/></svg>'
    };
    var names = { list: "列表循环到末尾停止", single: "单曲循环", shuffle: "随机播放" };

    btn.innerHTML = icons[disc.mode] || icons.list;
    btn.setAttribute("aria-label", names[disc.mode] || "播放模式");
    btn.classList.toggle("on", disc.mode !== "list");
  }

  function cycleDiscMode() {
    disc.mode = disc.mode === "list" ? "single" : (disc.mode === "single" ? "shuffle" : "list");
    renderDiscMode();
    var names = { list: "列表播放", single: "单曲循环", shuffle: "随机播放" };
    toast(names[disc.mode], 1400);
  }

  function updateDiscLike() {
    var item = curDisc();
    var btn = $("btnDiscLike");
    if (!btn) return;
    btn.classList.toggle("liked", !!(item && item.liked));
  }

  function toggleDiscLike() {
    var item = curDisc();
    if (!item) { toast("先放一首歌吧", 1800); return; }
    item.liked = !item.liked;
    Store.saveMusicIndex(disc.list);
    updateDiscLike();
    toast(item.liked ? "已喜欢" : "已取消喜欢", 1400);
  }


  /* ==================================================================
     邀请对话里的角色来评论这首歌
     ================================================================== */
  function invitePromptText(item) {
    var lines = [];
    lines.push("【邀请评论】");
    lines.push("");
    lines.push("歌名：" + (item.title || "未命名"));
    if (item.artist) lines.push("作者：" + item.artist);
    lines.push("");

    var lyr = String(item.lyrics || "").trim();
    if (lyr) {
      lines.push("歌词：");
      lines.push(lyr);
      lines.push("");
    }

    var tr = String(item.translation || "").trim();
    if (tr) {
      lines.push("译文：");
      lines.push(tr);
      lines.push("");
    }

    lines.push("请以你自己的身份，写一段对这首歌的评论，100 到 200 字，写得真诚一点，不要客套。");
    return lines.join("\n");
  }

  var pendingInvite = { sessionId: "", persona: null, model: "" };

  function openInvitePicker() {
    var item = curDisc();
    if (!item) { toast("先放一首歌吧", 1800); return; }

    pendingInvite = { sessionId: "", persona: null, model: "" };

    var box = $("inviteList");
    if (!box) return;

    var list = (state.sessions || []).slice();
    if (!list.length) {
      box.innerHTML = '<div class="empty-tip">还没有其它对话</div>';
    } else {
      list.sort(function (x, y) { return (y.updatedAt || 0) - (x.updatedAt || 0); });
      var html = "";
      list.forEach(function (ss) {
        var p = personaOf(ss);
        var canSearch = (ss.chat && ss.chat.model === "deepseek-v4-pro") ? false : true;
        var tags = [];
        if (ss.chat && ss.chat.thinking) tags.push("思考");
        if (ss.chat && ss.chat.webSearch && canSearch) tags.push("搜索");
        if (ss.chat && ss.chat.model === "deepseek-v4-pro") tags.push("Pro");

        html += '<button class="invite-item" type="button" data-invite="' + esc(ss.id) + '">' +
          '<img src="' + esc(avatarOf(p)) + '" alt="">' +
          '<div class="invite-item-main">' +
          '<div class="invite-item-title">' + esc(ss.title || "未命名对话") + "</div>" +
          '<div class="invite-item-sub">' + esc(p.name) + (tags.length ? " · " + tags.join(" · ") : "") + "</div>" +
          "</div></button>";
      });
      box.innerHTML = html;
    }

    closeSheet("discComments");
    openSheet("inviteSheet");
  }

  /* 第一步选中对话 → 第二步写字 */
  function pickInviteSession(sessionId) {
    var ss = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === sessionId) { ss = state.sessions[i]; break; }
    }
    if (!ss) { toast("找不到这个对话", 2000); return; }

    var persona = personaOf(ss);
    var model = (ss.chat && ss.chat.model) || "deepseek-flash";

    pendingInvite = { sessionId: ss.id, persona: persona, model: model };

    // 第二步：显示选中的人和邀请词输入
    if ($("inviteTarget")) {
      $("inviteTarget").innerHTML =
        '<img src="' + esc(avatarOf(persona)) + '" alt="">' +
        '<div class="invite-target-main">' +
        '<div class="invite-target-name">' + esc(persona.name || "助手") + "</div>" +
        '<div class="invite-target-sub">' + esc(model === "deepseek-v4-pro" ? "Pro 模型" : "Flash 模型") +
        " · " + esc(ss.title || "未命名对话") + "</div></div>";
    }

    // 沿用这个对话的开关状态
    if ($("inviteThink")) $("inviteThink").checked = !!(ss.chat && ss.chat.thinking);
    if ($("inviteSearch")) {
      $("inviteSearch").checked = !!(ss.chat && ss.chat.webSearch) && model !== "deepseek-v4-pro";
      $("inviteSearch").disabled = model === "deepseek-v4-pro";
    }
    if ($("inviteOptTip")) {
      $("inviteOptTip").textContent = model === "deepseek-v4-pro"
        ? "这个对话用的是 Pro 模型，不支持联网搜索"
        : "默认沿用这个对话的设置，也可以临时改";
    }

    if ($("inviteText")) $("inviteText").value = "";

    closeSheet("inviteSheet");
    openSheet("inviteWriteSheet");
  }

  /* 第二步：真正发送 */
  function sendInvite() {
    var item = curDisc();
    if (!item) return;

    var ss = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === pendingInvite.sessionId) { ss = state.sessions[i]; break; }
    }
    if (!ss) { toast("找不到这个对话", 2000); return; }

    closeSheet("inviteWriteSheet");

    var model = (ss.chat && ss.chat.model) || "deepseek-flash";

    var wantThink = $("inviteThink") ? $("inviteThink").checked : false;
    var wantSearch = $("inviteSearch") ? $("inviteSearch").checked : false;
    var inviteText = $("inviteText") ? $("inviteText").value.trim() : "";

    if (wantSearch && model === "deepseek-v4-pro") {
      toast("Pro 模型不支持联网搜索，已自动关闭", 2400);
      wantSearch = false;
    }

    var persona = personaOf(ss);

    var userContent = invitePromptText(item);
    if (inviteText) {
      userContent += "\n\n【邀请人的话】\n" + inviteText;
    }

    // 带上这个对话的完整上下文（角色卡 + 历史消息），
    // 再把「邀请评论」作为新的一轮接在后面
    var messages;
    try {
      messages = API.buildMessages(ss, settings) || [];
    } catch (e) {
      messages = [];
    }
    if (!messages.length) {
      messages.push({ role: "system", content: "你是「" + (persona.name || "助手") + "」。" });
    }
    messages.push({ role: "user", content: userContent });

    toast("正在邀请「" + (persona.name || "他") + "」写评论…", 2600);

    API.completeRich(settings, messages, 900, {
      model: model,
      thinking: wantThink,
      tools: wantSearch
    }).then(function (res) {
      var comment = String(res.text || "").trim();
      var reasoning = String(res.reasoning || "").trim();
      if (!comment) { toast("他没写出东西来", 2200); return; }

      // 1）先在聊天里建好这一轮（评论要用它的 id 做联动）
      var now = Date.now();

      // 挂在「当前最后一条」下面，这样切换分支时它会跟着一起隐藏，
      // 而不是像根节点那样永远可见
      var lastTurn = ss.messages.length ? ss.messages[ss.messages.length - 1] : null;
      var myBranch = null;
      if (lastTurn) {
        var lastEdit = lastTurn.edits[lastTurn.activeEdit || 0] || lastTurn.edits[0];
        myBranch = {
          turnId: lastTurn.id,
          editIndex: lastTurn.activeEdit || 0,
          replyIndex: lastEdit ? (lastEdit.activeReply || 0) : 0
        };
      }

      var turn = {
        id: Store.uid("t"),
        role: "user",
        createdAt: now,
        activeEdit: 0,
        branch: myBranch,
        edits: [{
          id: Store.uid("e"),
          text: "【邀请评论】请评价《" + (item.title || "未命名") + "》",
          createdAt: now,
          images: [],
          files: [],
          activeReply: 0,
          replies: [{
            id: Store.uid("r"),
            content: comment,
            reasoning: reasoning || "",
            model: model,
            createdAt: now + 1,
            usage: res.usage || null,
            cost: res.usage ? computeCost(model, res.usage, now) : null,
            duration: 0
          }]
        }]
      };

      // 2）写进评论区，带上来源信息
      if (!Array.isArray(item.comments)) item.comments = [];
      item.comments.push({
        text: comment,
        at: new Date().toLocaleString("zh-CN", {
          month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
        }),
        from: persona.name || "AI",
        avatar: avatarOf(persona),
        sessionId: ss.id,     // 来源对话（渲染时动态取角色头像）
        turnId: turn.id,      // 对应聊天里的那一轮（删消息/切分支时联动）
        replyId: turn.edits[0].replies[0].id,
        inviteText: inviteText || "",
        reasoning: reasoning || ""
      });
      Store.saveMusicIndex(disc.list);

      // 3）作为一条真实消息写进那个对话
      ss.messages.push(turn);
      ss.updatedAt = now;
      Store.save();

      // 如果正开着这个对话，刷新
      if (getSession() && getSession().id === ss.id) {
        renderMessages();
        renderDrawer();
      } else {
        renderDrawer();
      }

      renderDiscComments();
      toast("「" + (persona.name || "TA") + "」的评论已发布", 2200);
    }).catch(function (err) {
      toast(err && err.message ? err.message : "邀请失败", 3200);
    });
  }

  function openDiscComments() {
    var item = curDisc();
    if (!item) { toast("先放一首歌吧", 1800); return; }

    var title = $("discCommentTitle");
    if (title) title.textContent = "评论 · " + (item.title || "未命名");

    refreshDiscMe();
    renderDiscComments();
    $("discComments").hidden = false;
  }


  function profileOf() {
    var p = settings && settings.profile;
    return {
      name: (p && p.name) || "User",
      avatar: (p && p.avatar) || ""
    };
  }

  function profileAvatar() {
    return profileOf().avatar || "icons/user-default.png";
  }

  function refreshDiscMe() {
    var p = profileOf();
    if ($("discMeAvatar")) $("discMeAvatar").src = profileAvatar();
    if ($("discMeName")) $("discMeName").textContent = p.name;
  }

  var profileEdit = { avatar: "" };

  function openProfileEdit() {
    var p = profileOf();
    profileEdit.avatar = p.avatar || "";
    if ($("profileNameInput")) $("profileNameInput").value = p.name;
    if ($("profileAvatarPreview")) $("profileAvatarPreview").src = profileAvatar();
    openSheet("profileSheet");
  }

  function saveProfile() {
    settings.profile = {
      name: ($("profileNameInput") ? $("profileNameInput").value.trim() : "") || "User",
      avatar: profileEdit.avatar || ""
    };
    settings.profile.name = settings.profile.name.slice(0, 20);
    Store.save();
    refreshDiscMe();
    closeSheet("profileSheet");
    renderDiscComments();
    toast("资料已更新", 1400);
  }

  function renderDiscComments() {
    var item = curDisc();
    var body = $("discCommentBody");
    if (!body) return;

    var list = (item && item.comments) || [];
    if (!list.length) {
      body.innerHTML = '<div class="empty-tip" style="color:rgba(255,255,255,.45)">还没有评论</div>';
      return;
    }

    var html = "";
    var shown = 0;

    list.forEach(function (c, ci) {
      var fromName = c.from || "匿名";
      var av = c.avatar || "";

      // 有来源对话就以那个对话的角色卡为准（角色改了头像/名字，评论也跟着变）
      if (c.sessionId) {
        var ss = null;
        for (var si = 0; si < state.sessions.length; si++) {
          if (state.sessions[si].id === c.sessionId) { ss = state.sessions[si]; break; }
        }
        if (ss) {
          // 聊天里删掉了 / 切走了分支 → 这条评论也跟着不显示
          if (c.turnId) {
            var vis = Store.visibleTurns(ss);
            var stillThere = false;
            for (var vi = 0; vi < vis.length; vi++) {
              if (vis[vi].id === c.turnId) { stillThere = true; break; }
            }
            if (!stillThere) return;
          }

          var sp = personaOf(ss);
          fromName = sp.name || fromName;
          av = avatarOf(sp);
        }
      }

      if (!av) av = c.mine ? profileAvatar() : "icons/avatar-256.png";
      shown++;

      html += '<div class="disc-comment">' +
        '<img class="dc-avatar" src="' + esc(av) + '" alt="">' +
        '<div class="dc-body">' +
        '<div class="dc-head"><span class="dc-name">' + esc(fromName) + "</span>" +
        '<span class="dc-time">' + esc(c.at || "") + "</span>" +
        '<button class="dc-del" type="button" data-dc="' + ci + '" aria-label="删除">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
        "</button></div>";

      if (c.inviteText) {
        html += '<details class="dc-fold"><summary>邀请词</summary>' +
          '<div class="dc-fold-body">' + esc(c.inviteText) + "</div></details>";
      }

      if (c.reasoning) {
        html += '<details class="dc-fold think"><summary>思考过程</summary>' +
          '<div class="dc-fold-body">' + esc(c.reasoning) + "</div></details>";
      }

      html += '<div class="dc-text">' + esc(c.text) + "</div>" +
        "</div></div>";
    });

    body.innerHTML = html || '<div class="empty-tip">还没有评论</div>';
  }

  function sendDiscComment() {
    var item = curDisc();
    if (!item) return;

    var input = $("discCommentInput");
    var text = input ? input.value.trim() : "";
    if (!text) return;

    if (!Array.isArray(item.comments)) item.comments = [];
    var me = profileOf();
    item.comments.push({
      text: text.slice(0, 200),
      at: new Date().toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }),
      from: me.name,
      avatar: profileAvatar(),
      mine: true
    });

    Store.saveMusicIndex(disc.list);
    if (input) input.value = "";
    renderDiscComments();
    toast("已评论", 1200);
  }


  /* 取图片的主色调（缩到 24x24 求平均，足够稳） */
  function dominantColor(dataUrl) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        try {
          var c = document.createElement("canvas");
          c.width = 24;
          c.height = 24;
          var ctx = c.getContext("2d");
          ctx.drawImage(img, 0, 0, 24, 24);

          var d = ctx.getImageData(0, 0, 24, 24).data;
          var r = 0, g = 0, b = 0, n = 0;
          for (var i = 0; i < d.length; i += 4) {
            if (d[i + 3] < 128) continue;
            r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
          }
          if (!n) { resolve(""); return; }
          resolve("rgb(" + Math.round(r / n) + "," + Math.round(g / n) + "," + Math.round(b / n) + ")");
        } catch (e) { resolve(""); }
      };
      img.onerror = function () { resolve(""); };
      img.src = dataUrl;
    });
  }

  /* 打开「添加唱片」并切换成编辑模式 */
  /* 歌词态下，点歌名右边的「更多」打开编辑 */
  function openLyricTools() {
    if (lyric.stampMode) { lyric.stampMode = false; renderLyric(); toast("已退出打时间戳", 1500); return; }
    openLyricEditor();
  }


  function openTransEditor() {
    var item = curDisc();
    if (!item) { toast("先放一首歌吧", 1800); return; }
    $("transInput").value = item.translation || "";
    openSheet("transSheet");
  }

  function saveTrans() {
    var item = curDisc();
    if (!item) return;

    item.translation = $("transInput") ? $("transInput").value : "";
    Store.saveMusicIndex(disc.list);

    lyric.trans = String(item.translation || "").split(/\r?\n/).map(function (s) {
      return s.trim();
    });

    renderLyric();
    closeSheet("transSheet");
    toast("译文已保存", 1400);
  }

  /* 「设置歌词时间戳」→ 打开带播放进度条的编辑器 */
  function startStampMode() {
    closeSheet("lyricMenuSheet");
    openLyricEditor();
  }

  function openDiscEdit(discId) {
    var item = null;
    var realIdx = -1;
    for (var ei = 0; ei < disc.list.length; ei++) {
      if (disc.list[ei].id === discId) { item = disc.list[ei]; realIdx = ei; break; }
    }
    if (!item) return;

    disc.editingIndex = realIdx;
    disc.pending = {
      audioFile: null, cover: null, bg: null,
      color: item.color || "",
      albumIds: (item.albumIds || []).slice()
    };
    renderAlbumPick(disc.pending.albumIds);

    if ($("discNameInput")) $("discNameInput").value = item.title || "";
    if ($("discArtistInput")) $("discArtistInput").value = item.artist || "";
    if ($("discCoverPreview")) $("discCoverPreview").src = item.cover || DISC_COVER_DEFAULT;
    if ($("discBgPreview")) $("discBgPreview").src = item.bg || DISC_COVER_DEFAULT;
    if ($("discAudioName")) $("discAudioName").textContent = "（编辑中，不更换音频）";

    openSheet("discAddSheet");
  }

  function saveDiscEdit() {
    var i = disc.editingIndex;
    var item = disc.list[i];
    if (!item) return;

    item.title = ($("discNameInput") ? $("discNameInput").value.trim() : "") || item.title;
    item.artist = ($("discArtistInput") ? $("discArtistInput").value.trim() : "");
    if (disc.pending.cover) item.cover = disc.pending.cover;
    if (disc.pending.bg) item.bg = disc.pending.bg;
    if (disc.pending.color) item.color = disc.pending.color;
    item.albumIds = (disc.pending.albumIds || []).slice();

    Store.saveMusicIndex(disc.list).then(function () {
      closeSheet("discAddSheet");
      disc.editingIndex = -1;
      renderDiscNowPlaying();
      renderDiscList();
      toast("已更新", 1400);
    });
  }

  /* ==================================================================
     歌词
     ================================================================== */
  var lyric = {
    lines: [],       // [{ t: 秒, text }]，t = -1 表示还没打时间戳
    trans: [],       // 译文，和 lines 按下标对应
    cur: -1,
    stampMode: false,
    open: false,
    showTrans: true  // 「译」按钮：译文显示开关
  };

  function parseLrc(text) {
    var out = [];
    var raw = String(text || "").split(/\r?\n/);

    var re = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

    raw.forEach(function (line) {
      var times = [];
      var m;
      re.lastIndex = 0;
      while ((m = re.exec(line)) !== null) {
        var min = parseInt(m[1], 10);
        var sec = parseInt(m[2], 10);
        var frac = 0;
        if (m[3]) {
          frac = parseInt(m[3], 10) / Math.pow(10, m[3].length);
        }
        times.push(min * 60 + sec + frac);
      }

      var txt = line.replace(re, "").trim();
      if (!txt) return;

      if (times.length) {
        times.forEach(function (t) { out.push({ t: t, text: txt }); });
      } else {
        out.push({ t: -1, text: txt });
      }
    });

    // 有时间的排前面，没时间的留在末尾
    out.sort(function (x, y) {
      var a = x.t < 0 ? 1e9 : x.t;
      var b = y.t < 0 ? 1e9 : y.t;
      return a - b;
    });

    return out;
  }

  function lyricToText() {
    return lyric.lines.map(function (l) {
      if (l.t < 0) return l.text;
      var min = Math.floor(l.t / 60);
      var sec = l.t - min * 60;
      var s = ("0" + min).slice(-2) + ":" + ("00" + sec.toFixed(2)).slice(-5);
      return "[" + s + "]" + l.text;
    }).join("\n");
  }

  function renderLyric() {
    var body = $("lyricBody");
    if (!body) return;

    if (!lyric.lines.length) {
      body.innerHTML = '<div class="lyric-line">还没有歌词</div>' +
        '<div class="lyric-line" style="font-size:13px">点下面的「粘贴歌词」，或者先把纯文本粘贴进来，再逐行打时间戳</div>';
      return;
    }

    var html = "";
    lyric.lines.forEach(function (l, i) {
      var tag = "";
      if (lyric.stampMode) {
        tag = '<span class="stamp-tag">' + (l.t < 0 ? "--:--" : fmtClock(l.t)) + "</span>";
      }
      var tr = (lyric.showTrans && lyric.trans[i])
        ? '<span class="lyric-trans">' + esc(lyric.trans[i]) + "</span>"
        : "";
      html += '<div class="lyric-line' + (i === lyric.cur ? " on" : "") +
        (lyric.stampMode ? " stamp" : "") + '" data-li="' + i + '">' +
        tag + esc(l.text) + tr + "</div>";
    });
    body.innerHTML = html;
  }

  function syncLyric(time) {
    if (!lyric.open || !lyric.lines.length) return;

    var idx = -1;
    for (var i = 0; i < lyric.lines.length; i++) {
      if (lyric.lines[i].t >= 0 && lyric.lines[i].t <= time + 0.2) idx = i;
    }
    if (idx === lyric.cur) return;

    lyric.cur = idx;

    var body = $("lyricBody");
    if (!body) return;

    var nodes = body.querySelectorAll(".lyric-line");
    for (var k = 0; k < nodes.length; k++) {
      nodes[k].classList.toggle("on", k === idx);
    }

    if (idx >= 0 && nodes[idx]) {
      var el = nodes[idx];
      var target = el.offsetTop - body.clientHeight / 2 + el.offsetHeight / 2;
      if (target < 0) target = 0;
      body.scrollTo({ top: target, behavior: "smooth" });
    }
  }


  /* 歌词背景亮度（0.2 ~ 1.0） */
  function applyLyricBrightness(v) {
    var b = parseFloat(v);
    if (!isFinite(b)) b = 0.55;
    b = Math.max(0.2, Math.min(1, b));
    document.documentElement.style.setProperty("--lyric-bright", String(b));
  }

  function loadLyricBrightness() {
    var v = settings.lyricBrightness;
    if (typeof v !== "number" || !isFinite(v)) v = 0.55;
    applyLyricBrightness(v);
    if ($("lyricBright")) $("lyricBright").value = String(Math.round(v * 100));
  }

  function openLyric() {
    var item = curDisc();
    if (!item) { toast("先放一首歌吧", 1800); return; }

    lyric.lines = parseLrc(item.lyrics || "");
    lyric.cur = -1;
    lyric.open = true;
    lyric.stampMode = false;

    var bg = $("lyricBg");
    if (bg) {
      if (item.bg) bg.style.backgroundImage = 'url("' + item.bg + '")';
      else if (item.color) { bg.style.backgroundImage = ""; bg.style.backgroundColor = item.color; }
      else bg.style.backgroundImage = 'url("' + ((item.cover) || DISC_COVER_DEFAULT) + '")';
    }

    // 顶部「唱片箱」渐变成歌名 + 作者
    if ($("dhtMain")) $("dhtMain").textContent = item.title || "未命名唱片";
    if ($("dhtSub")) $("dhtSub").textContent = item.artist || "";

    lyric.trans = String(item.translation || "").split(/\r?\n/).map(function (s) {
      return s.trim();
    });

    // 歌词态才显示「译 / …」
    if ($("btnLyricTrans")) {
      $("btnLyricTrans").hidden = false;
      $("btnLyricTrans").classList.toggle("on", lyric.showTrans);
    }
    if ($("btnLyricMore")) $("btnLyricMore").hidden = false;

    renderLyric();
    $("discPage").classList.add("show-lyric");

    syncLyric(disc.audio ? disc.audio.currentTime : 0);
  }

  function closeLyric() {
    lyric.open = false;
    lyric.stampMode = false;
    $("discPage").classList.remove("show-lyric");

    if ($("dhtMain")) $("dhtMain").textContent = "唱片箱";
    if ($("dhtSub")) $("dhtSub").textContent = "";
    if ($("btnLyricTrans")) $("btnLyricTrans").hidden = true;
    if ($("btnLyricMore")) $("btnLyricMore").hidden = true;
  }

  /* ---------------- 歌词编辑器（带播放进度与时间戳录入） ---------------- */
  var le = {
    rows: [],          // [{ t: 秒, text: "" }]
    playing: false,
    wasPlaying: false
  };

  function lrcTime(t) {
    var m = Math.floor(t / 60);
    var s = t - m * 60;
    return ("0" + m).slice(-2) + ":" + ("00" + s.toFixed(2)).slice(-5);
  }

  function openLyricEditor() {
    var item = curDisc();
    if (!item) { toast("先放一首歌吧", 1800); return; }

    // 打开编辑时先停下来：音乐和朗读都暂停
    stopSpeaking();
    le.wasPlaying = !!(disc.audio && !disc.audio.paused);
    if (disc.audio) {
      disc.audio.pause();
      setDiscPlaying(false);
    }
    le.playing = false;

    le.rows = parseLrc(item.lyrics || "").map(function (l) {
      return { t: l.t, text: l.text };
    });
    if (!le.rows.length) le.rows.push({ t: -1, text: "" });

    $("lyricInput").value = item.lyrics || "";

    renderLeLines();
    syncLePlayer();
    updateLePlayBtn();
    openSheet("lyricSheet");
  }

  function closeLeSheet() {
    closeSheet("lyricSheet");

    // 退出时恢复之前的播放状态
    var audio = discAudioEl();
    if (le.wasPlaying && audio && audio.paused) {
      audio.play().then(function () { setDiscPlaying(true); }).catch(function () { });
    }
    le.wasPlaying = false;
    le.playing = false;
  }

  function renderLeLines() {
    var box = $("leLines");
    if (!box) return;

    var html = "";
    le.rows.forEach(function (r, i) {
      var stamp;
      if (r.t >= 0) {
        stamp = '<button class="le-stamp" type="button" data-stampdel="' + i + '">' +
          lrcTime(r.t) + ' <span class="le-del">×</span></button>';
      } else {
        stamp = '<button class="le-stamp none" type="button" data-stampadd="' + i + '">无</button>';
      }

      html += '<div class="le-line">' + stamp +
        '<input class="le-text" type="text" data-letext="' + i + '"' +
        ' value="' + esc(r.text) + '" placeholder="这一行歌词…" autocomplete="off">' +
        "</div>";
    });

    box.innerHTML = html;
  }

  function updateLePlayBtn() {
    var btn = $("lePlay");
    if (!btn) return;
    btn.classList.toggle("on", le.playing);
    btn.innerHTML = le.playing
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h4.5v14H5zM14.5 5H19v14h-4.5z"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l11 7-11 7z"/></svg>';
    btn.setAttribute("aria-label", le.playing ? "暂停" : "播放");
  }

  function syncLePlayer() {
    var a = disc.audio;
    if (!a) return;

    var dur = a.duration || 0;
    var cur = a.currentTime || 0;

    var seek = $("leSeek");
    if (seek && dur > 0) seek.value = String(Math.round(cur / dur * 1000));

    if ($("leCur")) $("leCur").textContent = fmtClock(cur);
    if ($("leDur")) $("leDur").textContent = fmtClock(dur);
  }

  function toggleLePlay() {
    var a = discAudioEl();
    if (!a.src) { toast("这张唱片还没加载音频", 2000); return; }

    if (a.paused) {
      a.play().then(function () {
        le.playing = true;
        updateLePlayBtn();
      }).catch(function () {
        toast("播放失败，再点一次试试", 2000);
      });
    } else {
      a.pause();
      le.playing = false;
      updateLePlayBtn();
      // 只有「暂停」这一刻才记时间戳
      captureLeStamp(a.currentTime);
    }
  }

  /* 暂停时把当前时间记到最后一行；如果最后一行还没写字，就替换它的时间 */
  function captureLeStamp(t) {
    var last = le.rows[le.rows.length - 1];

    if (last && !String(last.text || "").trim()) {
      last.t = t;
    } else {
      le.rows.push({ t: t, text: "" });
    }

    renderLeLines();
    syncLePlayer();

    var inputs = $("leLines") ? $("leLines").querySelectorAll(".le-text") : [];
    if (inputs.length) {
      try { inputs[inputs.length - 1].focus(); } catch (e) { }
    }
  }

  function saveLe() {
    var item = curDisc();
    if (!item) return;

    // 没文字、也没时间戳的空行丢掉
    var rows = le.rows.filter(function (r) {
      return String(r.text || "").trim() || r.t >= 0;
    });

    item.lyrics = rows.map(function (r) {
      if (r.t < 0) return r.text;
      return "[" + lrcTime(r.t) + "]" + r.text;
    }).join("\n");

    Store.saveMusicIndex(disc.list);

    lyric.lines = parseLrc(item.lyrics);
    lyric.cur = -1;
    renderLyric();

    closeLeSheet();
    toast(lyric.lines.length ? ("已保存 " + lyric.lines.length + " 行") : "歌词已清空", 1600);
  }

  function toggleStampMode() {
    lyric.stampMode = !lyric.stampMode;
    renderLyric();
    toast(lyric.stampMode ? "点某一行，把当前播放时间写进去" : "已退出打时间戳", 2000);
  }

  function stampLine(i) {
    var item = curDisc();
    if (!item || !lyric.lines[i]) return;

    var t = disc.audio ? disc.audio.currentTime : 0;
    lyric.lines[i].t = t;

    // 重新排序
    lyric.lines.sort(function (x, y) {
      var a = x.t < 0 ? 1e9 : x.t;
      var b = y.t < 0 ? 1e9 : y.t;
      return a - b;
    });

    item.lyrics = lyricToText();
    Store.saveMusicIndex(disc.list);

    lyric.cur = -1;
    renderLyric();
    syncLyric(t);
    toast("已设为 " + fmtClock(t), 1400);
  }


  /* ==================================================================
     专辑（播放列表）
     ================================================================== */
  var albumNew = { cover: "" };
  var albumEditingId = null;

  function editAlbumCover(albumId) {
    albumEditingId = albumId;
    var inp = $("albumEditCoverFile");
    if (!inp) return;
    inp.value = "";
    inp.click();
  }

  function openAlbums() {
    renderAlbums();
    if ($("btnAlbumSort")) {
      $("btnAlbumSort").textContent = "全部唱片：" + (disc.sortDesc ? "新的在前" : "旧的在前");
    }
    openSheet("albumSheet");
  }

  function renderAlbums() {
    var box = $("albumList");
    if (!box) return;

    var all = builtinAlbums();
    var html = "";

    all.forEach(function (alb) {
      var count = alb.id === "fav"
        ? disc.list.filter(function (m) { return m && m.liked; }).length
        : disc.list.length;

      var cover = alb.id === "fav"
        ? ((disc.list.filter(function (m) { return m && m.liked; })[0] || {}).cover || DISC_COVER_DEFAULT)
        : ((disc.list[0] || {}).cover || DISC_COVER_DEFAULT);

      html += '<button class="album-item' + (disc.context === alb.id ? " on" : "") +
        '" type="button" data-album="' + alb.id + '">' +
        '<img src="' + esc(cover) + '" alt="">' +
        '<div class="album-item-main">' +
        '<div class="album-item-name">' + esc(alb.name) + "</div>" +
        '<div class="album-item-sub">' + count + " 张唱片</div>" +
        "</div></button>";
    });

    // 用户专辑
    disc.albums.forEach(function (alb) {
      var ids = alb.discIds || [];
      var count = disc.list.filter(function (m) { return m && ids.indexOf(m.id) !== -1; }).length;

      html += '<button class="album-item' + (disc.context === alb.id ? " on" : "") +
        '" type="button" data-album="' + esc(alb.id) + '">' +
        '<img src="' + esc(alb.cover || DISC_COVER_DEFAULT) + '" alt="">' +
        '<div class="album-item-main">' +
        '<div class="album-item-name">' + esc(alb.name) + "</div>" +
        '<div class="album-item-sub">' + count + " 张唱片</div>" +
        "</div>" +
        '<span class="album-item-del" data-albumcover="' + esc(alb.id) + '">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L18 10a2.8 2.8 0 10-4-4L4 16z"/></svg>' +
        "</span>" +
        '<span class="album-item-del" data-albumdel="' + esc(alb.id) + '">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>' +
        "</span></button>";
    });

    box.innerHTML = html;
  }

  function switchAlbum(id) {
    disc.context = id;
    disc.cur = 0;

    var list = ctxList();
    closeSheet("albumSheet");

    if (list.length) {
      playDisc(0);
    } else {
      renderDiscNowPlaying();
      renderDiscList();
      toast(ctxName() + " 里还没有唱片", 2000);
    }
  }

  function openAlbumNew() {
    albumNew.cover = "";
    if ($("albumNameInput")) $("albumNameInput").value = "";
    if ($("albumCoverPreview")) $("albumCoverPreview").src = DISC_COVER_DEFAULT;
    openSheet("albumNewSheet");
  }

  function createAlbum() {
    var name = $("albumNameInput") ? $("albumNameInput").value.trim() : "";
    if (!name) { toast("给专辑起个名字", 1800); return; }

    var alb = {
      id: Store.uid("al"),
      name: name.slice(0, 40),
      cover: albumNew.cover || "",
      discIds: [],
      createdAt: Date.now()
    };

    disc.albums.push(alb);
    Store.saveAlbums(disc.albums);

    closeSheet("albumNewSheet");
    renderAlbums();
    toast("专辑已创建", 1500);
  }

  function openDiscBox() {
    closeDrawer();
    var el = $("discPage");
    if (!el) return;
    el.classList.add("open");
    el.setAttribute("aria-hidden", "false");

    Promise.all([Store.listMusic(), Store.listAlbums()]).then(function (res) {
      disc.list = res[0] || [];
      disc.albums = res[1] || [];
      if (disc.cur < 0 && disc.list.length) disc.cur = 0;
      renderDiscNowPlaying();
      renderDiscList();
      setDiscPlaying(disc.audio && !disc.audio.paused);
    });
  }

  function closeDiscBox() {
    var el = $("discPage");
    if (!el) return;
    el.classList.remove("open");
    el.setAttribute("aria-hidden", "true");
    // 音乐不停止，继续后台播放
  }

  function saveDiscItem(item) {
    disc.list.push(item);
    return Store.saveMusicIndex(disc.list).then(function () {
      renderDiscNowPlaying();
      renderDiscList();
    });
  }

  function deleteDisc(discId) {
    var item = null;
    for (var di = 0; di < disc.list.length; di++) {
      if (disc.list[di].id === discId) { item = disc.list[di]; break; }
    }
    if (!item) return;

    confirmDialog("删除这张唱片？", "音频文件也会一起删除。", "删除").then(function (ok) {
      if (!ok) return;

      var curNow = curDisc();
      if (curNow && curNow.id === discId) {
        var a = discAudioEl();
        a.pause();
        a.removeAttribute("src");
        setDiscPlaying(false);
        releaseDiscUrl();
      }

      var realIdx = disc.list.indexOf(item);
      if (realIdx >= 0) disc.list.splice(realIdx, 1);

      var ctxNow = ctxList();
      if (disc.cur >= ctxNow.length) disc.cur = Math.max(0, ctxNow.length - 1);

      Store.delMusicAudio(item.id);
      Store.saveMusicIndex(disc.list).then(function () {
        renderDiscNowPlaying();
        renderDiscList();
      });
    });
  }

  /* ---------- 添加唱片 ---------- */

  function renderAlbumPick(selected) {
    var box = $("discAlbumPick");
    if (!box) return;

    selected = selected || [];

    if (!disc.albums.length) {
      box.innerHTML = '<span class="album-chip" style="opacity:.5">还没有专辑，可以在右上角菜单里新建</span>';
      return;
    }

    var html = "";
    disc.albums.forEach(function (alb) {
      var on = selected.indexOf(alb.id) !== -1 ? " on" : "";
      html += '<button class="album-chip' + on + '" type="button" data-pickalbum="' + esc(alb.id) + '">' +
        esc(alb.name) + "</button>";
    });
    box.innerHTML = html;
  }

  function openDiscAdd() {
    disc.editingIndex = -1;
    disc.pending = { audioFile: null, cover: null, bg: null, color: "", albumIds: [] };
    renderAlbumPick([]);
    $("discAudioName").textContent = "支持 mp3 / m4a / wav / ogg / flac 等";
    if ($("discNameInput")) $("discNameInput").value = "";
    if ($("discArtistInput")) $("discArtistInput").value = "";
    $("discCoverPreview").src = DISC_COVER_DEFAULT;
    $("discBgPreview").src = DISC_COVER_DEFAULT;
    openSheet("discAddSheet");
  }

  function readImageForDisc(file, maxSide) {
    return compressImage(file, maxSide || 1400, 0.88);
  }

  function savePendingDisc() {
    // 编辑模式：不换音频
    if (disc.editingIndex >= 0) {
      saveDiscEdit();
      return;
    }

    if (!disc.pending.audioFile) {
      toast("先选一个音乐文件", 2200);
      return;
    }

    var f = disc.pending.audioFile;
    var id = Store.uid("m");

    var nameInput = $("discNameInput");
    var typed = nameInput ? nameInput.value.trim() : "";
    var title = typed || f.name.replace(/\.[^.]+$/, "").slice(0, 60) || "未命名唱片";

    var artistInput = $("discArtistInput");
    var artist = artistInput ? artistInput.value.trim().slice(0, 40) : "";

    Store.putMusicAudio(id, f).then(function (ok) {
      if (!ok) { toast("保存音频失败（空间不足？）", 2600); return; }

      return saveDiscItem({
        id: id,
        title: title,
        artist: artist,
        color: disc.pending.color || "",
        cover: disc.pending.cover || "",
        bg: disc.pending.bg || "",
        albumIds: disc.pending.albumIds || [],
        recorded: false,
        createdAt: Date.now()
      }).then(function () {
        closeSheet("discAddSheet");
        if (disc.cur < 0) playDisc(0);
        toast("已加入唱片箱", 1600);
      });
    });
  }

  /* ---------- 录音成唱片 ---------- */
  function startDiscRecord() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("这台设备不支持录音", 2400);
      return;
    }

    disc.recordMode = true;
    disc.recordChunks = [];

    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      disc.recordStream = stream;

      var mime = "";
      var cands = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
      for (var i = 0; i < cands.length; i++) {
        try {
          if (!MediaRecorder.isTypeSupported || MediaRecorder.isTypeSupported(cands[i])) { mime = cands[i]; break; }
        } catch (e) { }
      }

      var rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      disc.recorder = rec;

      rec.ondataavailable = function (e) {
        if (e.data && e.data.size) disc.recordChunks.push(e.data);
      };

      rec.onstop = function () {
        var blob = new Blob(disc.recordChunks, { type: rec.mimeType || "audio/webm" });
        disc.recordChunks = [];

        if (disc.recordStream) {
          disc.recordStream.getTracks().forEach(function (t) { t.stop(); });
          disc.recordStream = null;
        }
        disc.recorder = null;

        if (blob.size < 1200) { toast("没录到声音", 2200); return; }

        var id = Store.uid("m");
        Store.putMusicAudio(id, blob).then(function (ok) {
          if (!ok) { toast("保存录音失败", 2600); return; }
          return saveDiscItem({
            id: id,
            title: "录音 " + new Date().toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }),
            cover: "",
            bg: "",
            recorded: true,
            createdAt: Date.now()
          });
        }).then(function () {
          toast("录音已加入唱片箱", 1800);
        });
      };

      rec.start();
      toast("开始录音，再点一次结束", 2600);

      var btn = $("btnDiscRecord");
      if (btn) btn.classList.add("recording");
    }).catch(function () {
      disc.recordMode = false;
      toast("麦克风权限被拒绝", 2600);
    });
  }

  function stopDiscRecord() {
    if (disc.recorder && disc.recorder.state !== "inactive") {
      try { disc.recorder.stop(); } catch (e) { }
    }
    disc.recordMode = false;

    var btn = $("btnDiscRecord");
    if (btn) btn.classList.remove("recording");
  }

  /* ==================================================================
     语音输入：长按输入框录音，松手转成文字
     ================================================================== */
  var voiceState = {
    media: null,
    rec: null,
    chunks: [],
    holding: false,
    busy: false
  };

  function voiceSupported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia &&
      typeof MediaRecorder !== "undefined");
  }

  function showVoiceBar(text) {
    var bar = $("voiceBar");
    if (!bar) return;
    bar.hidden = !text;
    var t = $("voiceText");
    if (t) t.textContent = text || "";
  }

  function stopVoiceTracks() {
    if (voiceState.media) {
      try {
        voiceState.media.getTracks().forEach(function (tr) { tr.stop(); });
      } catch (e) { }
      voiceState.media = null;
    }
  }


  /* 把录音（WebM/Ogg/任意格式）解码成 16-bit 单声道 PCM WAV。
     ASR 只接受 16-bit PCM WAV 或 Ogg Opus，而安卓 WebView 的 MediaRecorder
     通常只能输出 WebM，所以必须先自己转一道。 */
  function encodeWavFromBuffer(audioBuf, targetRate) {
    var rate = targetRate || 16000;
    var src = audioBuf.getChannelData(0);
    var srcRate = audioBuf.sampleRate;
    var ratio = srcRate / rate;
    var len = Math.floor(src.length / ratio);
    if (len < 1) len = 1;

    var samples = new Int16Array(len);
    for (var i = 0; i < len; i++) {
      var pos = i * ratio;
      var i0 = Math.floor(pos);
      var i1 = i0 + 1 < src.length ? i0 + 1 : i0;
      var frac = pos - i0;
      var v = src[i0] * (1 - frac) + src[i1] * frac;
      if (v > 1) v = 1;
      if (v < -1) v = -1;
      samples[i] = v < 0 ? v * 0x8000 : v * 0x7FFF;
    }

    var buffer = new ArrayBuffer(44 + samples.length * 2);
    var view = new DataView(buffer);

    function writeStr(off, str) {
      for (var k = 0; k < str.length; k++) view.setUint8(off + k, str.charCodeAt(k));
    }

    writeStr(0, "RIFF");
    view.setUint32(4, 36 + samples.length * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);              // PCM
    view.setUint16(22, 1, true);              // 单声道
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);       // byte rate
    view.setUint16(32, 2, true);              // block align
    view.setUint16(34, 16, true);             // 16 bit
    writeStr(36, "data");
    view.setUint32(40, samples.length * 2, true);

    new Int16Array(buffer, 44).set(samples);
    return new Blob([buffer], { type: "audio/wav" });
  }

  function blobToWav(blob) {
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return Promise.reject(new Error("设备不支持音频解码"));

    return blob.arrayBuffer().then(function (buf) {
      var ctx = new Ctx();
      return ctx.decodeAudioData(buf).then(function (audioBuf) {
        try { ctx.close(); } catch (e) { }
        return encodeWavFromBuffer(audioBuf, 16000);
      }, function () {
        try { ctx.close(); } catch (e) { }
        throw new Error("录音解码失败，请重试");
      });
    });
  }

  function startVoice() {
    if (voiceState.busy) return;

    // 长按说话时先暂停唱片，松手再继续
    if (disc.audio && !disc.audio.paused) {
      disc.wasPlaying = true;
      disc.audio.pause();
      setDiscPlaying(false);
    }
    if (!voiceSupported()) {
      toast("这台设备不支持录音", 2600);
      return;
    }

    voiceState.holding = true;
    voiceState.chunks = [];

    // 长按会选中文字/弹放大镜，先清掉
    try { if (window.getSelection) window.getSelection().removeAllRanges(); } catch (e) { }

    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      if (!voiceState.holding) {
        try { stream.getTracks().forEach(function (tr) { tr.stop(); }); } catch (e) { }
        return;
      }

      voiceState.media = stream;

      var mime = "";
      var cands = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/webm"];
      for (var i = 0; i < cands.length; i++) {
        try {
          if (!MediaRecorder.isTypeSupported || MediaRecorder.isTypeSupported(cands[i])) {
            mime = cands[i];
            break;
          }
        } catch (e) { }
      }

      var rec;
      try {
        rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (e) {
        toast("无法启动录音", 2600);
        stopVoiceTracks();
        showVoiceBar("");
        return;
      }

      voiceState.rec = rec;

      rec.ondataavailable = function (ev) {
        if (ev.data && ev.data.size) voiceState.chunks.push(ev.data);
      };

      rec.onstop = function () {
        var type = rec.mimeType || mime || "audio/webm";
        var blob = new Blob(voiceState.chunks, { type: type });
        voiceState.chunks = [];
        stopVoiceTracks();
        showVoiceBar("");

        if (blob.size < 1500) {
          toast("没听到声音，再说一次？", 2200);
          return;
        }

        // 安卓录出来是 WebM，ASR 不认，先转成 16-bit PCM WAV
        showVoiceBar("正在转写…");
        blobToWav(blob).then(function (wav) {
          transcribeVoice(wav);
        }).catch(function (err) {
          showVoiceBar("");
          toast(err && err.message ? err.message : "录音处理失败", 3000);
        });
      };

      try {
        rec.start();
        showVoiceBar("松手结束 · 正在听…");
      } catch (e) {
        toast("录音启动失败", 2600);
        stopVoiceTracks();
        showVoiceBar("");
      }
    }).catch(function () {
      voiceState.holding = false;
      showVoiceBar("");
      toast("麦克风权限被拒绝，请在系统设置里允许录音", 3400);
    });
  }

  function stopVoice() {
    voiceState.holding = false;

    // 松手后把唱片接着放
    if (disc.wasPlaying && disc.audio) {
      disc.wasPlaying = false;
      disc.audio.play().then(function () { setDiscPlaying(true); }).catch(function () { });
    }
    if (voiceState.rec && voiceState.rec.state !== "inactive") {
      try { voiceState.rec.stop(); } catch (e) { }
      voiceState.rec = null;
    }
  }

  function transcribeVoice(blob) {
    if (!settings.apiKey) {
      toast("请先填写 API Key 才能转写", 2600);
      return;
    }
    if (voiceState.busy) return;

    voiceState.busy = true;
    showVoiceBar("正在转写…");

    API.asr(blob, settings).then(function (text) {
      voiceState.busy = false;
      showVoiceBar("");

      var t = String(text || "").trim();
      if (!t) { toast("没听清，再说一次？", 2200); return; }

      var cur = $input.value;
      $input.value = cur ? (cur + (/[\s\n]$/.test(cur) ? "" : " ") + t) : t;
      autoResize();
      updateSendState();
      try { $input.focus(); } catch (e) { }
      toast("已转成文字", 1400);
    }).catch(function (err) {
      voiceState.busy = false;
      showVoiceBar("");
      toast(err && err.message ? err.message : "转写失败", 3400);
    });
  }

  /* 长按 520ms 开始录音，松手结束 */
  (function bindVoiceInput() {
    var holdTimer = null;

    function begin(e) {
      if (e && e.target && e.target !== $input) return;
      if (holdTimer) clearTimeout(holdTimer);
      holdTimer = setTimeout(function () {
        holdTimer = null;
        startVoice();
      }, 520);
    }

    function cancelTimer() {
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    }

    function end() {
      cancelTimer();
      if (voiceState.holding) stopVoice();
    }

    $input.addEventListener("touchstart", begin, { passive: true });
    $input.addEventListener("touchend", end, { passive: true });
    $input.addEventListener("touchcancel", end, { passive: true });
    $input.addEventListener("touchmove", function () {
      // 手指移动说明不是长按，取消计时（但已经开始录音就继续）
      if (!voiceState.holding) cancelTimer();
    }, { passive: true });

    // 桌面端调试
    $input.addEventListener("mousedown", begin);
    $input.addEventListener("mouseup", end);
    $input.addEventListener("mouseleave", end);

    // 长按弹出系统菜单先拦掉
    $input.addEventListener("contextmenu", function (e) {
      if (voiceState.holding) e.preventDefault();
    });
  })();

  function doSend() {
    if (streaming) return;
    var text = $input.value.trim();
    var atts = pendingAttachments.slice();
    if (!text && !atts.length) return;
    if (!settings.apiKey) {
      toast("请先填写 API Key");
      openSettings();
      return;
    }

    // 修改已发送的内容：走另一条路径
    if (editingTurnId) {
      var ef = findTurn(editingTurnId);
      if (ef) {
        var visEf = Store.visibleTurns(ef.session);
        var posEf = -1;
        for (var vi = 0; vi < visEf.length; vi++) {
          if (visEf[vi].id === ef.turn.id) { posEf = vi; break; }
        }
        var rest = posEf >= 0 ? (visEf.length - 1 - posEf) : 0;

        if (rest > 0) {
          confirmDialog(
            "修改这条输入？",
            "后面还有 " + rest + " 条对话，会先隐藏起来。切回这条输入原来的版本就能再看到它们。",
            "修改"
          ).then(function (ok) {
            if (ok) commitEdit(ef, text, atts);
          });
          return;
        }
        commitEdit(ef, text, atts);
        return;
      }
      editingTurnId = null;
      updateEditingHint();
    }

    lastUserText = text;
    $input.value = "";
    clearAttachments();
    autoResize();
    updateSendState();

    var session = getSession();
    var isNew = !session;
    if (!session) {
      session = createSession();
    }

    if (isNew || session.messages.length === 0) {
      session.title = trimTitle(text || (atts.length ? "图片 / 文件" : "新对话"));
    }

    // 内容已发出，清掉这个对话的草稿
    session.draft = "";
    session.draftAttachments = [];

    // 新消息挂在「当前可见的最后一条」的当前输入版本下
    var visNow = Store.visibleTurns(session);
    var lastVis = visNow.length ? visNow[visNow.length - 1] : null;

    addMessage(session, {
      id: Store.uid("u"),
      role: "user",
      createdAt: Date.now(),
      branch: lastVis ? {
        turnId: lastVis.id,
        editIndex: lastVis.activeEdit,
        replyIndex: (lastVis.edits[lastVis.activeEdit] || {}).activeReply || 0
      } : null,
      edits: [{
        id: Store.uid("e"),
        text: text,
        createdAt: Date.now(),
        images: atts.filter(function (a) { return a.type === "image"; }).map(function (a) { return a.dataUrl; }),
        sendImages: collectSendImages(atts),
        sendNote: collectSendNote(atts),
        imageSizes: collectImageSizes(atts),
        files: atts.filter(function (a) { return a.type === "file"; }).map(function (a) { return { name: a.name, text: a.text }; }),
        replies: [],
        activeReply: 0
      }],
      activeEdit: 0
    });

    renderMessages();
    renderDrawer();
    scrollToBottom(false);
    startGeneration(session);
  }

  /* 历史消息里可能留着旧版本压出来的超大图（>8192 像素），
     每次发送都会被重新打包导致接口报错。发送前就地重压一遍。 */
  function repairSessionImages(session) {
    if (!session) return Promise.resolve(false);

    var jobs = [];
    var changed = false;

    (session.messages || []).forEach(function (t) {
      (t.edits || []).forEach(function (ed) {
        if (!Array.isArray(ed.images)) return;

        ed.images.forEach(function (url, idx) {
          if (typeof url !== "string" || url.indexOf("data:image") !== 0) return;
          if (url.length < 120000) return;   // 小图不可能是超大尺寸，跳过省时间

          jobs.push(new Promise(function (resolve) {
            var im = new Image();
            im.onload = function () {
              if (im.width <= 8000 && im.height <= 8000) { resolve(); return; }

              var sc = Math.min(8000 / im.width, 8000 / im.height);
              var cw = Math.max(1, Math.round(im.width * sc));
              var ch = Math.max(1, Math.round(im.height * sc));

              var cv = document.createElement("canvas");
              cv.width = cw;
              cv.height = ch;
              var cx = cv.getContext("2d");
              cx.fillStyle = "#fff";
              cx.fillRect(0, 0, cw, ch);
              cx.drawImage(im, 0, 0, cw, ch);

              try {
                ed.images[idx] = cv.toDataURL("image/jpeg", 0.9);
                changed = true;
              } catch (e) { }
              resolve();
            };
            im.onerror = function () { resolve(); };
            im.src = url;
          }));
        });
      });
    });

    if (!jobs.length) return Promise.resolve(false);

    return Promise.all(jobs).then(function () {
      if (changed) {
        try { Store.save(); } catch (e) { }
      }
      return changed;
    });
  }

  function startGeneration(session, targetTurnId) {
    var vis = Store.visibleTurns(session);
    var turn = null;

    // 指定了目标就生成那一条（比如对历史回复点重新生成），否则生成最后一条
    if (targetTurnId) {
      for (var ti = 0; ti < vis.length; ti++) {
        if (vis[ti].id === targetTurnId) { turn = vis[ti]; break; }
      }
    }
    if (!turn) turn = vis.length ? vis[vis.length - 1] : null;

    if (!turn || !turn.edits || !turn.edits.length) { setStreaming(false); return; }

    var edit = turn.edits[turn.activeEdit] || turn.edits[0];
    var reply = edit.replies[edit.activeReply];

    if (!reply) {
      reply = {
        id: Store.uid("r"),
        content: "",
        reasoning: "",
        model: API.modelOf(session, settings),
        createdAt: Date.now()
      };
      edit.replies.push(reply);
      edit.activeReply = edit.replies.length - 1;
    }

    reply.model = API.modelOf(session, settings);
    reply.createdAt = Date.now();
    reply.error = false;

    // 后面整段流式逻辑沿用 assistant 这个名字
    var assistant = reply;

    var turnEl = document.querySelector('.turn-block[data-turn="' + turn.id + '"]');
    if (!turnEl) {
      renderMessages();
      turnEl = document.querySelector('.turn-block[data-turn="' + turn.id + '"]');
    }
    var oldAi = turnEl ? turnEl.querySelector(".msg.ai") : null;
    if (oldAi && oldAi.parentNode) oldAi.parentNode.removeChild(oldAi);

    var node = aiNode(turn, assistant, { streaming: true });
    if (turnEl) turnEl.appendChild(node); else $messages.appendChild(node);
    scrollToBottom(false);

    var bubble = node.querySelector(".bubble");
    var streamEl = document.createElement("div");
    streamEl.className = "stream-text";
    var textNode = document.createTextNode("");
    var caret = document.createElement("span");
    caret.className = "caret";
    streamEl.appendChild(textNode);
    streamEl.appendChild(caret);
    bubble.appendChild(streamEl);

    var reasonBox = null;
    var reasonBody = null;

    setStreaming(true);
    controller = typeof AbortController !== "undefined" ? new AbortController() : null;

    var started = Date.now();
    var rafPending = false;

    function scheduleScroll() {
      if (!autoScroll) return;
      if (userTouching) return;      // 用户正在滑，先让他滑
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(function () {
        rafPending = false;
        if (!autoScroll || userTouching) return;
        $chat.scrollTop = $chat.scrollHeight;
        markProgScroll();
      });
    }

    function ensureReasonBox() {
      if (reasonBox) return;
      reasonBox = document.createElement("div");
      reasonBox.className = "reasoning open";
      reasonBox.innerHTML = '<button class="reasoning-head" type="button">' +
        '<svg class="spark" viewBox="0 0 24 24" aria-hidden="true">' +
        '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>' +
        "<span>正在深度思考…</span>" +
        '<svg class="arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>' +
        "</button><div class=\"reasoning-body\"></div>";
      node.insertBefore(reasonBox, bubble);
      reasonBody = reasonBox.querySelector(".reasoning-body");
    }

    var searchNote = null;
    function showSearch(info) {
      if (!searchNote) {
        searchNote = document.createElement("div");
        searchNote.className = "search-note";
        node.insertBefore(searchNote, bubble);
      }
      if (info.phase === "start") {
        var q = (info.action && info.action.queries) ? info.action.queries.join(" · ") : "";
        var u = (info.action && info.action.url) ? info.action.url : "";
        searchNote.textContent = "正在联网搜索 " + (q || u || "");
        searchNote.classList.add("active");
      } else {
        searchNote.textContent = "已联网搜索";
        searchNote.classList.remove("active");
      }
      scheduleScroll();
    }

    var firstToken = true;

    // 先修掉历史里超大尺寸的图片，再发请求
    repairSessionImages(session).then(function () {
    API.chat({
      settings: settings,
      session: session,
      signal: controller ? controller.signal : undefined,
      onTool: showSearch,
      onCitations: function (anns) {
        assistant.citations = (anns || []).map(function (a) {
          var c = a.url_citation || {};
          return { url: c.url, title: c.title || c.url };
        }).filter(function (c) { return c.url; });
      },
      onReasoning: function (chunk) {
        ensureReasonBox();
        assistant.reasoning += chunk;
        reasonBody.appendChild(document.createTextNode(chunk));
        if (autoScroll) reasonBody.scrollTop = reasonBody.scrollHeight;
        scheduleScroll();
      },
      onDelta: function (chunk) {
        if (firstToken) {
          firstToken = false;
          if (reasonBox) {
            reasonBox.classList.remove("open");
            reasonBox.querySelector(".reasoning-head span").textContent =
              "深度思考（已用 " + ((Date.now() - started) / 1000).toFixed(0) + " 秒）";
          }
        }
        assistant.content += chunk;
        textNode.appendData(chunk);
        scheduleScroll();
      },
      onUsage: function (u) {
        assistant.usage = u;
      },
      onDone: finish,
      onFinish: function () {}
    }).catch(function (err) {
      finish(err);
    });
    });

    function finish(err) {
      if (assistant.done) return;
      assistant.done = true;
      setStreaming(false);
      controller = null;

      var duration = Math.round((Date.now() - started) / 1000);
      assistant.duration = duration;
      delete assistant.pending;

      if (err) {
        if (err.aborted) {
          if (!assistant.content) {
            // 完全没输出：移除空消息
            var idx = session.messages.indexOf(assistant);
            if (idx >= 0) session.messages.splice(idx, 1);
            renderMessages();
            toast("已停止");
            Store.save();
            return;
          }
          assistant.content += "\n\n_（已停止生成）_";
        } else {
          assistant.error = true;
          assistant.content = err.message || "请求失败";
        }
      }

      if (!assistant.content && !assistant.reasoning) {
        assistant.error = true;
        assistant.content = "没有收到回复内容，请重试";
      }

      // 结算本次用量与费用
      if (assistant.usage && !assistant.error) {
        try {
          assistant.cost = computeCost(assistant.model || API.modelOf(session, settings), assistant.usage, started);
        } catch (e) { /* 计费失败不影响展示 */ }
      }

      if (searchNote) {
        searchNote.textContent = "已联网搜索";
        searchNote.classList.remove("active");
      }

      // 用最终形态替换节点（重新渲染这一回合，才能带出价格按钮和版本箭头）
      if (turnEl && turnEl.parentNode) {
        var fresh = turnNode(turn);
        turnEl.parentNode.replaceChild(fresh, turnEl);
      } else if (node.parentNode) {
        node.parentNode.replaceChild(aiNode(turn, assistant), node);
      }

      session.updatedAt = Date.now();
      renderDrawer();
      Store.save();
      Store.createSnapshot();
      if (autoScroll) scrollToBottom(true);

      // 自动朗读：顶栏喇叭打开时，回复完成后直接读出来
      if (settings.autoRead && !assistant.error && assistant.content) {
        var targetId = assistant.id;
        var targetSession = session;
        var targetReply = assistant;
        setTimeout(function () {
          var cur = getSession();
          if (cur && cur.id === targetSession.id) speakReply(targetReply);
        }, 350);
      }

      // 后台整理长期记忆（不影响当前回复，失败也无所谓）
      if (!assistant.error) {
        setTimeout(function () {
          try { maybeUpdateMemory(session); } catch (e) { }
        }, 1500);
      }
    }
  }

  function stopGeneration() {
    if (controller) {
      try { controller.abort(); } catch (e) {}
    }
  }

  /* ==================================================================
     消息操作
     ================================================================== */
  /* 切换对话：各自保留草稿，并退出修改模式，避免内容串到别的对话 */
  function switchToSession(sid) {
    if (state.activeId === sid) { closeDrawer(); return; }

    var prev = getSession();

    if (editingTurnId) {
      // 正在改别的对话的内容，直接丢弃
      exitEditing(true);
    } else if (prev) {
      prev.draft = $input.value;
      prev.draftAttachments = pendingAttachments.slice();
    }

    state.activeId = sid;
    closeDrawer();

    var cur = getSession();
    $input.value = (cur && cur.draft) || "";
    pendingAttachments = (cur && cur.draftAttachments) ? cur.draftAttachments.slice() : [];
    renderAttachments();
    autoResize();
    updateSendState();

    renderMessages();
    renderTopbar();
    renderDrawer();
    snapToBottom();
    Store.save();
  }

  /* ==================================================================
     收藏
     ================================================================== */
  function favKey(sessionId, turnId, side, editIndex, replyIndex) {
    return [sessionId, turnId, side, editIndex,
      (replyIndex === null || replyIndex === undefined) ? "-" : replyIndex].join("|");
  }

  function isFav(sessionId, turnId, side, editIndex, replyIndex) {
    if (!sessionId) return false;
    var k = favKey(sessionId, turnId, side, editIndex, replyIndex);
    var list = state.favorites || [];
    for (var i = 0; i < list.length; i++) {
      if (favKey(list[i].sessionId, list[i].turnId, list[i].side, list[i].editIndex, list[i].replyIndex) === k) return true;
    }
    return false;
  }

  function toggleFav(turnId, side, editIndex, replyIndex) {
    var s = getSession();
    if (!s) return false;

    var turn = null;
    for (var i = 0; i < s.messages.length; i++) {
      if (s.messages[i].id === turnId) { turn = s.messages[i]; break; }
    }
    if (!turn) return false;

    var edit = turn.edits[editIndex] || turn.edits[0];
    var text = side === "user"
      ? (edit.text || "")
      : ((edit.replies[replyIndex] || {}).content || "");
    if (!text) { toast("这条没有内容，不能收藏"); return false; }

    var list = state.favorites || (state.favorites = []);
    var k = favKey(s.id, turnId, side, editIndex, replyIndex);

    for (var j = 0; j < list.length; j++) {
      if (favKey(list[j].sessionId, list[j].turnId, list[j].side, list[j].editIndex, list[j].replyIndex) === k) {
        list.splice(j, 1);
        Store.save();
        return false;
      }
    }

    list.unshift({
      id: Store.uid("f"),
      sessionId: s.id,
      turnId: turnId,
      side: side,
      editIndex: editIndex,
      replyIndex: side === "user" ? null : replyIndex,
      preview: String(text).slice(0, 140),
      at: Date.now()
    });
    Store.save();
    return true;
  }

  /* ==================================================================
     搜索
     ================================================================== */
  var searchTimer = null;
  var searchHits = [];
  var searchShown = 0;
  var SEARCH_PAGE = 30;

  /* dir: "left" = 向左飞出（跳走了）；其它 = 向右飞出（退回抽屉） */
  function slideOut(el, dir) {
    el.classList.remove("open");
    if (dir === "left") {
      el.style.transform = "translateX(-100%)";
      setTimeout(function () { el.style.transform = ""; }, 360);
    } else {
      el.style.transform = "";
    }
    el.setAttribute("aria-hidden", "true");
  }

  /* fromBack: true = 从左侧飞回来（用户点返回） */
  function slideIn(el, fromBack) {
    // 先「关掉过渡」把元素摆到起始位置，再恢复过渡滑入，
    // 否则移除 open 时过渡已经启动，后续设置会被合并掉。
    el.style.transition = "none";
    el.classList.remove("open");
    el.style.transform = fromBack ? "translateX(-100%)" : "translateX(100%)";

    void el.offsetWidth;   // 强制应用起始状态

    el.style.transition = "";
    el.style.transform = "";
    el.classList.add("open");
    el.setAttribute("aria-hidden", "false");
  }

  function openSearch(fromBack) {
    closeDrawer();
    slideIn($("searchPage"), !!fromBack);
    setTimeout(function () { try { $("searchInput").focus(); } catch (e) { } }, 280);
  }

  function closeSearch(dir) {
    slideOut($("searchPage"), dir);
  }

  function makeHit(s, turn, side, ei, ri, text, visible) {
    var ed = turn.edits[ei];
    var active = !!visible[turn.id] && turn.activeEdit === ei &&
      (side === "user" || (ed && ed.activeReply === ri));

    return {
      sessionId: s.id,
      sessionTitle: s.title,
      turnId: turn.id,
      side: side,
      editIndex: ei,
      replyIndex: ri,
      text: text,
      visible: active,
      think: false
    };
  }

  function doSearch() {
    var kw = $("searchInput").value.trim();
    $("btnSearchClear").hidden = !kw;

    if (!kw) { searchHits = []; renderSearch(true); return; }

    var lower = kw.toLowerCase();
    var hits = [];
    var sessions = state.sessions || [];

    for (var i = 0; i < sessions.length; i++) {
      var s = sessions[i];
      var visible = {};
      Store.visibleTurns(s).forEach(function (t) { visible[t.id] = true; });

      for (var ti = 0; ti < s.messages.length; ti++) {
        var turn = s.messages[ti];
        if (!turn || !turn.edits) continue;

        for (var ei = 0; ei < turn.edits.length; ei++) {
          var ed = turn.edits[ei];
          if (!ed) continue;

          var ut = String(ed.text || "");
          if (ut && ut.toLowerCase().indexOf(lower) !== -1) {
            hits.push(makeHit(s, turn, "user", ei, null, ut, visible));
          }

          var reps = ed.replies || [];
          for (var ri = 0; ri < reps.length; ri++) {
            var content = String(reps[ri].content || "");
            var reason = String(reps[ri].reasoning || "");

            if (content && content.toLowerCase().indexOf(lower) !== -1) {
              hits.push(makeHit(s, turn, "ai", ei, ri, content, visible));
            } else if (reason && reason.toLowerCase().indexOf(lower) !== -1) {
              var h = makeHit(s, turn, "ai", ei, ri, reason, visible);
              h.think = true;
              hits.push(h);
            }
          }
        }
      }
    }

    searchHits = hits;
    renderSearch(true);
  }

  function highlight(text, kw) {
    var lower = text.toLowerCase();
    var k = kw.toLowerCase();
    var out = "";
    var idx = 0;
    var at;
    var guard = 0;

    while ((at = lower.indexOf(k, idx)) !== -1 && guard++ < 60) {
      out += esc(text.slice(idx, at));
      out += "<mark>" + esc(text.slice(at, at + k.length)) + "</mark>";
      idx = at + k.length;
    }
    out += esc(text.slice(idx));
    return out;
  }

  function hitNode(hit, kw) {
    var b = document.createElement("button");
    b.className = "search-hit";
    b.type = "button";
    b.setAttribute("data-hit", hit.sessionId + "\u0001" + hit.turnId + "\u0001" +
      hit.side + "\u0001" + hit.editIndex + "\u0001" + (hit.replyIndex === null ? "-" : hit.replyIndex));

    var badges = '<span class="hit-badge' + (hit.side === "ai" ? " ai" : "") + '">' +
      (hit.side === "ai" ? (hit.think ? "思考" : "回复") : "输入") + "</span>";
    if (!hit.visible) badges += '<span class="hit-badge branch">其他分支</span>';

    var lower = hit.text.toLowerCase();
    var at2 = lower.indexOf(kw.toLowerCase());
    var start = Math.max(0, at2 - 40);
    var snippet = hit.text.slice(start, start + 170);

    b.innerHTML =
      '<div class="hit-top">' + badges +
      '<span class="hit-title">' + esc(hit.sessionTitle || "") + "</span></div>" +
      '<div class="hit-text">' + (start > 0 ? "…" : "") + highlight(snippet, kw) + "</div>";

    return b;
  }

  function renderSearch(reset) {
    var list = $("searchList");
    var kw = $("searchInput").value.trim();

    if (reset) { list.innerHTML = ""; searchShown = 0; }

    if (!searchHits.length) {
      $("searchHint").hidden = false;
      $("searchHint").textContent = kw
        ? "没有找到包含「" + kw + "」的内容"
        : "输入关键词，会在所有对话的输入、思考和回复里查找";
      $("searchMoreWrap").hidden = true;
      return;
    }

    $("searchHint").hidden = false;
    $("searchHint").textContent = "共 " + searchHits.length + " 条结果";

    var end = Math.min(searchHits.length, searchShown + SEARCH_PAGE);
    var frag = document.createDocumentFragment();
    for (var i = searchShown; i < end; i++) frag.appendChild(hitNode(searchHits[i], kw));
    list.appendChild(frag);
    searchShown = end;

    $("searchMoreWrap").hidden = searchShown >= searchHits.length;
    $("btnSearchMore").textContent = "加载更多（还有 " + (searchHits.length - searchShown) + " 条）";
  }

  /* ==================================================================
     跳转与返回
     ================================================================== */
  var returnTo = null;

  function updateMenuButton() {
    var btn = $("btnMenu");
    if (!btn) return;
    if (returnTo) {
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>';
      btn.setAttribute("aria-label", "返回");
    } else {
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
      btn.setAttribute("aria-label", "对话列表");
    }
  }

  function ensureTurnRendered(turnId) {
    var s = getSession();
    if (!s) return;

    var vis = Store.visibleTurns(s);
    var pos = -1;
    for (var i = 0; i < vis.length; i++) {
      if (vis[i].id === turnId) { pos = i; break; }
    }
    if (pos < 0) return;

    // 已经在当前窗口里就不用动
    if (pos >= viewStart && pos < viewEnd) return;

    // 否则直接渲染这一条「附近」的一段，而不是从末尾往上堆
    var start = Math.max(0, pos - Math.floor(PAGE_SIZE / 2));
    var end = Math.min(vis.length, start + PAGE_SIZE);
    if (end - start < PAGE_SIZE) start = Math.max(0, end - PAGE_SIZE);

    renderWindow(start, end);
  }

  /* 搜索 / 收藏命中的消息可能不在当前选中的分支上。
     visibleTurns() 只认「每一级祖先选中的那个版本」串起来的那条链，
     所以光切目标自己的版本没用——必须沿 branch 链把每一级祖先的
     选中版本都拨到目标所在的那条路径上，它才会被渲染出来。 */
  function activateBranchPath(s, targetTurn) {
    var all = (s && s.messages) || [];
    var byId = {};
    for (var i = 0; i < all.length; i++) byId[all[i].id] = all[i];

    var changed = 0;
    var node = targetTurn;
    var seen = {};
    var guard = 0;

    while (node && node.branch && ++guard < 200000) {
      if (seen[node.id]) break;        // 防环
      seen[node.id] = 1;

      var parent = byId[node.branch.turnId];
      if (!parent || !parent.edits) break;

      var ei = parseInt(node.branch.editIndex, 10) || 0;
      if (!parent.edits[ei]) break;

      if ((parent.activeEdit || 0) !== ei) {
        parent.activeEdit = ei;
        changed++;
      }

      var ri = node.branch.replyIndex;
      if (ri !== null && ri !== undefined) {
        var pe = parent.edits[parent.activeEdit || 0];
        var rn = parseInt(ri, 10) || 0;
        if (pe && pe.replies && pe.replies[rn] && (pe.activeReply || 0) !== rn) {
          pe.activeReply = rn;
          changed++;
        }
      }

      node = parent;
    }

    return changed;
  }

  /* 把某条消息滚到可视区最顶端（而不是居中）。
     tolerance 为 0 时无条件对齐；大于 0 时，已经贴合就跳过，
     避免图片撑开高度后反复微调造成的抖动。 */
  function scrollTurnToTop(turnId, tolerance) {
    var el = document.querySelector('.turn-block[data-turn="' + turnId + '"]');
    if (!el) return false;
    if (!$chat || !$chat.offsetHeight) return false;

    var GAP = 8;   // 留一点呼吸空间，别让第一条紧贴屏幕顶边
    var delta = el.getBoundingClientRect().top - $chat.getBoundingClientRect().top;

    if (tolerance && Math.abs(delta - GAP) <= tolerance) return true;

    var want = $chat.scrollTop + delta - GAP;
    var max = $chat.scrollHeight - $chat.clientHeight;

    if (want < 0) want = 0;
    // 目标在对话末尾时，下方内容不够把它顶上去，滚到最底就行——
    // 末尾那条本来就在眼前，不用硬凑贴顶。
    $chat.scrollTop = want > max ? max : want;
    markProgScroll();
    return true;
  }

  function jumpToTarget(info, backTo) {
    var s = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === info.sessionId) { s = state.sessions[i]; break; }
    }
    if (!s) { toast("找不到这条对话"); return; }

    var turn = null;
    for (var j = 0; j < s.messages.length; j++) {
      if (s.messages[j].id === info.turnId) { turn = s.messages[j]; break; }
    }
    if (!turn) { toast("这条消息已经不在了"); return; }

    var switched = false;

    var targetEi = parseInt(info.editIndex, 10) || 0;
    if (turn.activeEdit !== targetEi && turn.edits[targetEi]) {
      turn.activeEdit = targetEi;
      switched = true;
    }

    var ed = turn.edits[turn.activeEdit];
    if (info.side === "ai" && ed && info.replyIndex !== null &&
        info.replyIndex !== undefined && ed.replies[info.replyIndex] &&
        ed.activeReply !== info.replyIndex) {
      ed.activeReply = info.replyIndex;
      switched = true;
    }

    /* 命中的消息可能躺在别的分支上：先把整条祖先链拨到它所在的路径，
       否则 visibleTurns() 算不到它，页面只会弹一句「比较早」却不跳。 */
    if (activateBranchPath(s, turn) > 0) switched = true;

    state.activeId = s.id;
    returnTo = backTo || null;
    updateMenuButton();

    // 先把目标那段渲染好，再让搜索页飞走，避免露出空背景
    renderMessages(turn.id);
    renderTopbar();
    renderDrawer();
    Store.save();

    // 同步先把位置摆好，搜索页滑出时目标就已经在顶部，不会先闪到别处
    scrollTurnToTop(turn.id, 0);

    closeSearch("left");
    closeFavs("left");
    closeDrawer();

    /* 目标是停在可视区顶部而不是居中：居中时一半上下文在头顶，
       用户容易分不清自己点的是哪一条。 */
    var tries = 0;
    function alignTarget() {
      tries++;
      var ok = scrollTurnToTop(turn.id, tries === 1 ? 0 : 6);
      if (!ok) {
        if (tries < 3) { setTimeout(alignTarget, 150); return; }
        toast("找不到这条消息，它所在的分支可能已经被删除", 2600);
        return;
      }
      if (tries === 1) {
        var el = document.querySelector('.turn-block[data-turn="' + turn.id + '"]');
        if (el) {
          el.classList.add("flash");
          setTimeout(function () { el.classList.remove("flash"); }, 1800);
        }
      }
      // 图片 / 折叠块撑开后高度会变，第二次只做微调
      if (tries < 2) setTimeout(alignTarget, 260);
    }
    setTimeout(alignTarget, 160);

    if (switched) {
      toast("已切换到这条消息所在的版本，原来的分支可以用箭头切回", 3400);
    }
  }

  /* ==================================================================
     收藏夹页面
     ================================================================== */
  var favShown = 0;
  var FAV_PAGE = 30;

  function openFavs(fromBack) {
    closeDrawer();
    slideIn($("favPage"), !!fromBack);
    renderFavs(true);
  }

  function closeFavs(dir) {
    slideOut($("favPage"), dir);
  }

  function favNode(f) {
    var s = null;
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === f.sessionId) { s = state.sessions[i]; break; }
    }

    var b = document.createElement("button");
    b.className = "search-hit";
    b.type = "button";
    b.setAttribute("data-fav", f.id);

    var badge = '<span class="hit-badge' + (f.side === "ai" ? " ai" : "") + '">' +
      (f.side === "ai" ? "回复" : "输入") + "</span>";
    if (!s) badge += '<span class="hit-badge branch">对话已删除</span>';

    b.innerHTML =
      '<div class="hit-top">' + badge +
      '<span class="hit-title">' + esc(s ? s.title : "(已删除)") + "</span>" +
      '<span style="flex:none">' + esc(fmtDay(f.at)) + "</span></div>" +
      '<div class="hit-text">' + esc(f.preview) + "</div>";

    return b;
  }

  function renderFavs(reset) {
    var list = $("favList");
    var favs = (state.favorites || []).slice();

    if (reset) { list.innerHTML = ""; favShown = 0; }

    if (!favs.length) {
      $("favHint").hidden = false;
      $("favHint").textContent = "还没有收藏。点消息下面的星星，就能把输入或回复收藏到这里";
      $("favMoreWrap").hidden = true;
      return;
    }

    $("favHint").hidden = false;
    $("favHint").textContent = "共 " + favs.length + " 条收藏";

    var end = Math.min(favs.length, favShown + FAV_PAGE);
    var frag = document.createDocumentFragment();
    for (var i = favShown; i < end; i++) frag.appendChild(favNode(favs[i]));
    list.appendChild(frag);
    favShown = end;

    $("favMoreWrap").hidden = favShown >= favs.length;
    $("btnFavMore").textContent = "加载更多（还有 " + (favs.length - favShown) + " 条）";
  }

  /* ==================================================================
     置顶
     ================================================================== */
  function togglePin(sid) {
    for (var i = 0; i < state.sessions.length; i++) {
      if (state.sessions[i].id === sid) {
        var s = state.sessions[i];
        s.pinned = !s.pinned;
        Store.save();
        renderDrawer();
        toast(s.pinned ? "已置顶这条对话" : "已取消置顶", 1600);
        return;
      }
    }
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        resolve();
      } catch (e) {
        reject(e);
      }
      document.body.removeChild(ta);
    });
  }

  function findTurn(id) {
    var s = getSession();
    if (!s) return null;
    for (var i = 0; i < s.messages.length; i++) {
      if (s.messages[i].id === id) return { turn: s.messages[i], index: i, session: s };
    }
    return null;
  }

  function findReply(turn, replyId) {
    var edit = turn.edits[turn.activeEdit] || turn.edits[0];
    var list = edit.replies;
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === replyId) return list[i];
    }
    return list[edit.activeReply] || list[list.length - 1];
  }

  /* 只替换这一个回合的 DOM，避免整页重渲染导致滚动跳动 */
  function refreshTurn(turn) {
    var old = document.querySelector('.turn-block[data-turn="' + turn.id + '"]');
    if (!old || !old.parentNode) { renderMessages(); return; }
    old.parentNode.replaceChild(turnNode(turn), old);
  }

  /* 切换版本后，后面的分支可能整段出现或消失，所以要整体重排 */
  function refreshAfterSwitch(turn) {
    var old = document.querySelector('.turn-block[data-turn="' + turn.id + '"]');
    var prevTop = old ? old.getBoundingClientRect().top : null;

    renderMessages();

    var neu = document.querySelector('.turn-block[data-turn="' + turn.id + '"]');
    if (neu && prevTop !== null) {
      $chat.scrollTop += (neu.getBoundingClientRect().top - prevTop);
    }
  }

  function handleAction(act, turnId, side, replyId, editIndexAttr, replyIndexAttr) {
    var f = findTurn(turnId);
    if (!f) return;

    var turn = f.turn;
    var s = f.session;
    var edit = turn.edits[turn.activeEdit] || turn.edits[0];

    // 收藏 / 取消收藏
    if (act === "star") {
      var ei = editIndexAttr === null || editIndexAttr === undefined || editIndexAttr === ""
        ? turn.activeEdit : (parseInt(editIndexAttr, 10) || 0);
      var ri = replyIndexAttr === null || replyIndexAttr === undefined || replyIndexAttr === ""
        ? null : (parseInt(replyIndexAttr, 10) || 0);
      if (side === "ai" && ri === null) ri = (turn.edits[ei] || {}).activeReply || 0;

      var on = toggleFav(turn.id, side === "ai" ? "ai" : "user", ei, ri);
      refreshTurn(turn);
      toast(on ? "已收藏" : "已取消收藏", 1400);
      return;
    }
    var reply = replyId ? findReply(turn, replyId)
      : (edit.replies[edit.activeReply] || edit.replies[edit.replies.length - 1]);

    // 左右切换版本
    if (act === "vprev" || act === "vnext") {
      var dir = act === "vnext" ? 1 : -1;
      if (side === "user") {
        var n = turn.edits.length;
        turn.activeEdit = (turn.activeEdit + dir + n) % n;
      } else {
        var m = edit.replies.length;
        edit.activeReply = (edit.activeReply + dir + m) % m;
      }
      refreshAfterSwitch(turn);
      s.updatedAt = Date.now();
      Store.save();
      return;
    }

    if (act === "speak") { speakReply(reply); return; }

    if (act === "usage") {
      var card = document.querySelector('.usage-card[data-for="' + reply.id + '"]');
      if (card) card.hidden = !card.hidden;
      return;
    }

    if (act === "copy") {
      var text = side === "user" ? (edit.text || "") : ((reply && reply.content) || "");
      copyText(text).then(function () {
        toast("已复制");
      }).catch(function () {
        toast("复制失败");
      });
      return;
    }

    if (act === "del") {
      confirmDialog("删除这一轮对话？", "这条输入和它下面的各个版本都会一起删除。", "删除").then(function (ok) {
        if (!ok) return;
        var deadId = turn.id;

        // 语音缓存跟着回复一起删
        if (Store.delTts) {
          (turn.edits || []).forEach(function (ed) {
            (ed.replies || []).forEach(function (rp) { Store.delTts(rp.id); });
          });
        }

        // 这条消息以及它下面所有的子孙（分支链上的后代）一起删掉。
        // 之前是把子节点挪回根分支，结果删了上面一条、下面的内容还留着，
        // 评论也不会跟着消失——那就不是消息树了。
        var deadIds = [deadId];
        var grew = true;
        var guardDel = 0;
        while (grew && guardDel++ < 200) {
          grew = false;
          s.messages.forEach(function (t) {
            if (t && t.branch && t.branch.turnId &&
              deadIds.indexOf(t.branch.turnId) !== -1 &&
              deadIds.indexOf(t.id) === -1) {
              deadIds.push(t.id);
              grew = true;
            }
          });
        }

        s.messages = (s.messages || []).filter(function (t) {
          return deadIds.indexOf(t.id) === -1;
        });

        // 这些消息对应的评论也一起删（唱片箱里不再显示）
        Store.listMusic().then(function (music) {
          var changed = false;
          (music || []).forEach(function (it) {
            if (!it || !Array.isArray(it.comments)) return;
            var before = it.comments.length;
            it.comments = it.comments.filter(function (c) {
              return !(c && c.turnId && deadIds.indexOf(c.turnId) !== -1);
            });
            if (it.comments.length !== before) changed = true;
          });
          if (changed) {
            Store.saveMusicIndex(music);
            if (disc.list && disc.list.length) {
              disc.list = music;
              if ($("discPage") && $("discPage").classList.contains("show")) {
                renderDiscComments();
              }
            }
          }
        });

        s.updatedAt = Date.now();
        renderMessages();
        renderDrawer();
        Store.save();
      });
      return;
    }

    // 重新生成：在当前输入下再开一个版本
    if (act === "retry") {
      if (edit.replies.length >= 6) {
        toast("同一条输入最多重新生成 6 次", 2400);
        return;
      }
      edit.replies.push({
        id: Store.uid("r"),
        content: "",
        reasoning: "",
        model: API.modelOf(s, settings),
        createdAt: Date.now()
      });
      edit.activeReply = edit.replies.length - 1;

      // 换了回复版本，后面挂在旧回复上的对话会自动隐藏，所以整页重排
      refreshAfterSwitch(turn);
      Store.save();
      setStreaming(false);
      startGeneration(s, turn.id);
      scrollToBottom(false);
      return;
    }

    // 修改自己说过的话：把内容放回输入框，改完再发出去
    if (act === "editmsg") {
      var curEdit = turn.edits[turn.activeEdit] || turn.edits[0];

      editingTurnId = turn.id;
      $input.value = curEdit.text || "";

      pendingAttachments = [];
      (curEdit.images || []).forEach(function (url) {
        pendingAttachments.push({ type: "image", dataUrl: url });
      });
      (curEdit.files || []).forEach(function (f) {
        pendingAttachments.push({ type: "file", name: f.name, text: f.text });
      });

      renderAttachments();
      autoResize();
      updateSendState();
      updateEditingHint();
      try { $input.focus(); } catch (e) { }
      scrollToBottom(false);
      return;
    }
  }

  /* ==================================================================
     备份
     ================================================================== */
  function downloadBlob(name, text) {
    var blob = new Blob([text], { type: "application/json;charset=utf-8" });

    // iOS Safari 不支持 <a download>：优先走系统「分享 / 存储到文件」
    var file = null;
    try { file = new File([blob], name, { type: "application/json" }); } catch (e) { }

    if (file && navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
      navigator.share({ files: [file], title: "DeepFish 备份" }).catch(function () {
        // 用户取消，或分享失败 → 退回普通下载
        fallbackDownload(blob, name);
      });
      return;
    }
    fallbackDownload(blob, name);
  }

  function fallbackDownload(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function b64EncodeUnicode(str) {
    return btoa(unescape(encodeURIComponent(str)));
  }

  // 导出对话框：导出时可选择是否包含 API Key
  function showExportDialog() {
    openModal({
      title: "导出备份文件",
      message: "将生成一个 JSON 备份文件，包含全部对话记录。\n备份里可以不含 API Key，更安全。",
      okText: "导出",
      cancelText: "取消"
    }).then(function (ok) {
      if (!ok) return;
      doExport(true);
    });
  }


  /* 把任意 blob 交给系统保存（安卓走分享面板，浏览器走下载） */


  /* Blob → 纯 base64（不带 data: 前缀） */
  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var s = String(reader.result || "");
        var i = s.indexOf(",");
        resolve(i >= 0 ? s.slice(i + 1) : s);
      };
      reader.onerror = function () { reject(new Error("读取数据失败")); };
      reader.readAsDataURL(blob);
    });
  }

  function errText(e) {
    if (!e) return "未知错误";
    if (typeof e === "string") return e;
    var parts = [];
    if (e.message) parts.push(e.message);
    if (e.code) parts.push("code=" + e.code);
    if (e.errorMessage) parts.push(e.errorMessage);
    return parts.length ? parts.join(" / ") : String(e);
  }

  /* 兜底：分享面板打不开时，直接写进公共 Documents 目录 */
  function saveToDocuments(blob, name, onFail) {
    var cap = window.Capacitor;
    var FS = cap && cap.Plugins && cap.Plugins.Filesystem;
    if (!FS) { if (onFail) onFail("没有文件系统插件"); return; }

    blobToBase64(blob).then(function (b64) {
      return FS.writeFile({
        path: name,
        data: b64,
        directory: "DOCUMENTS"
      });
    }).then(function (r) {
      toast("已保存到 Documents/" + name, 4000);
    }).catch(function (e2) {
      if (onFail) onFail(errText(e2));
    });
  }

  function exportBlob(blob, name) {
    var applied = false;

    if (isNative()) {
      try {
        var cap = window.Capacitor;
        var FS = cap.Plugins && cap.Plugins.Filesystem;
        var Share = cap.Plugins && cap.Plugins.Share;

        if (FS && Share) {
          applied = true;

          blobToBase64(blob).then(function (b64) {
            return FS.writeFile({
              path: name,
              data: b64,
              directory: "CACHE"
            });
          }).then(function (res) {
              return Share.share({
                title: "保存导出文件",
                files: [res.uri],
                dialogTitle: "保存「" + name + "」"
              });
            }).then(function () {
              toast("已保存", 2200);
            }).catch(function (err) {
              console.warn(err);
              // 分享面板打不开 → 直接往公共 Documents 目录写一份
              saveToDocuments(blob, name, function (e2) {
                toast("保存失败：" + errText(err) + " / " + e2, 6000);
              });
            });
        }
      } catch (e) { applied = false; }
    }

    if (!applied) {
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        if (a.parentNode) a.parentNode.removeChild(a);
        URL.revokeObjectURL(url);
      }, 1500);
    }
  }

  function doExport(noKey) {
    var pack = Store.exportFile(!noKey);
    var applied = false;

    if (isNative()) {
      try {
        var cap = window.Capacitor;
        var FS = cap.Plugins && cap.Plugins.Filesystem;
        var Share = cap.Plugins && cap.Plugins.Share;
        if (FS) {
          applied = true;

          // 先写到应用缓存（作为中转），再用系统「分享 → 保存到文件」让用户自己选位置。
          // 这样不需要存储权限，Android 11+ 也能存到任意目录。
          // Capacitor 6 语义：不传 encoding 时，data 会被当成 base64 解码后写入。
          // 所以这里必须先自己编成 base64（UTF-8 的 base64）。
          FS.writeFile({
            path: pack.name,
            data: b64EncodeUnicode(pack.json),
            directory: "CACHE"
          }).then(function (res) {
            if (Share && res && res.uri) {
              // 注意：分享「文件」必须用 files 数组，
              // 用 url 只是把一段文本/链接丢出去，接收方拿不到文件。
              return Share.share({
                title: "保存备份文件",
                files: [res.uri],
                dialogTitle: "保存「" + pack.name + "」"
              }).then(function () {
                toast("备份已保存", 2200);
              }).catch(function (err) {
                console.warn(err);
                saveToDocuments(new Blob([pack.json], { type: "application/json" }), pack.name,
                  function (e2) {
                    toast("保存失败：" + errText(err) + " / " + e2, 6000);
                  });
              });
            }

            toast("已写入应用缓存，可在分享面板里另存", 2600);
          }).catch(function (e) {
            console.warn(e);
            // 原生写入失败 → 退回浏览器下载（桌面浏览器可用）
            downloadBlob(pack.name, pack.json);
            toast("导出受限，请用「分享」保存", 2600);
          });
        }
      } catch (e) { applied = false; }
    }

    if (!applied) {
      downloadBlob(pack.name, pack.json);
      toast("备份已导出（" + Math.round(pack.size / 1024) + " KB）");
    }
    Store.saveImmediate();
  }


  /* ==================================================================
     导出为 DeepSeek 官方 v3 格式（可被官方 App / 网页版导入）
     格式参考官方导出包：
       manifest.json        {"export_format_version":3}
       user.json            {user_id,email,mobile,oauth_profiles}
       chat_sessions/<uuid>.json
         { id,title,pinned,current_message_id,inserted_at,updated_at,
           messages:[{ id,parent_id,role,status,thinking_enabled,
                       search_enabled,accumulated_token_usage,inserted_at,
                       fragments:[{type,content,...}] }] }
     fragments 类型：REQUEST / RESPONSE / THINK
     ================================================================== */

  function isoTime(ts) {
    var d = new Date(ts || Date.now());
    return d.toISOString();
  }

  /* 由任意字符串生成稳定的 UUID（同一会话每次导出得到同一个 id） */
  function stableUuid(seed) {
    var h1 = 0x811c9dc5, h2 = 0xc2b2ae35, h3 = 0x27d4eb2f, h4 = 0x165667b1;
    var s = String(seed || "");
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      h1 = (h1 ^ c) * 0x01000193;
      h2 = (h2 ^ c) * 0x85ebca6b;
      h3 = (h3 ^ c) * 0xc2b2ae35;
      h4 = (h4 ^ c) * 0x27d4eb2f;
    }
    function hex(n) {
      var v = (n >>> 0).toString(16);
      while (v.length < 8) v = "0" + v;
      return v;
    }
    var all = hex(h1) + hex(h2) + hex(h3) + hex(h4);
    return all.slice(0, 8) + "-" + all.slice(8, 12) + "-4" + all.slice(13, 16) +
      "-a" + all.slice(17, 20) + "-" + all.slice(20, 32);
  }

  function buildOfficialSession(ss) {
    var msgs = [];
    var nextId = 1;
    var lastId = null;

    var turns = Store.visibleTurns(ss);

    turns.forEach(function (turn) {
      if (!turn || !turn.edits || !turn.edits.length) return;
      var edit = turn.edits[turn.activeEdit] || turn.edits[0];
      if (!edit) return;

      var text = String(edit.text || "").trim();
      var hasAttach = (edit.images && edit.images.length) || (edit.files && edit.files.length);
      if (!text && !hasAttach) return;

      // ---- 用户消息 ----
      var uid = nextId++;
      var uFrags = [];
      if (text) uFrags.push({ type: "REQUEST", content: text });

      if (hasAttach) {
        // 官方 schema 里 FILE 条目的 inserted_at / is_image 是必填的，
        // 少了会导致整个片段被丢弃（历史消息里的附件信息就没了）。
        var fileList = [];
        var attachAt = isoTime(edit.createdAt || turn.createdAt);

        (edit.files || []).forEach(function (f, fi) {
          fileList.push({
            id: stableUuid((f && f.name ? f.name : "file") + fi),
            file_name: (f && f.name) || ("附件" + (fi + 1)),
            file_size: (f && f.size) || 0,
            token_usage: null,
            inserted_at: attachAt,
            export_path: null,
            is_image: false,
            width: null,
            height: null
          });
        });

        (edit.images || []).forEach(function (im, ii) {
          fileList.push({
            id: stableUuid("img" + ii + String(im).length),
            file_name: "image_" + (ii + 1) + ".jpg",
            file_size: 0,
            token_usage: null,
            inserted_at: attachAt,
            export_path: null,
            is_image: true,
            width: null,
            height: null
          });
        });

        if (fileList.length) uFrags.push({ type: "FILE", files: fileList });
      }

      msgs.push({
        id: uid,
        parent_id: lastId,
        role: "USER",
        status: "FINISHED",
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: isoTime(edit.createdAt || turn.createdAt),
        fragments: uFrags
      });
      lastId = uid;

      // ---- 助手消息 ----
      // 关键：官方 buildTree 要求「父子角色必须交替」。
      // 以前遇到空回复会直接 return，导致下一个 USER 挂在 USER 下面，
      // 官方会判 backupInvalidBranches 而拒绝导入。所以这里必须补一条 ASSISTANT。
      var reply = (edit.replies || [])[edit.activeReply] || (edit.replies || [])[0];

      var aid = nextId++;
      var aFrags = [];
      var replyText = (reply && !reply.error) ? String(reply.content || "") : "";
      var replyThink = (reply && !reply.error) ? String(reply.reasoning || "") : "";

      if (replyThink) {
        aFrags.push({ type: "THINK", content: replyThink, elapsed_secs: 0 });
      }
      if (replyText) {
        aFrags.push({ type: "RESPONSE", content: replyText });
      } else {
        // 空回复也得有内容，否则这一轮等于没有助手消息
        aFrags.push({ type: "RESPONSE", content: "（无内容）" });
      }

      var usage = (reply && reply.usage) || {};
      msgs.push({
        id: aid,
        parent_id: uid,
        role: "ASSISTANT",
        status: "FINISHED",
        thinking_enabled: !!replyThink,
        search_enabled: false,
        accumulated_token_usage: usage.completion_tokens || 0,
        inserted_at: isoTime((reply && reply.createdAt) || edit.createdAt),
        fragments: aFrags
      });
      lastId = aid;
    });

    return {
      id: stableUuid(ss.id || ss.title || String(Math.random())),
      title: String(ss.title || "未命名对话").slice(0, 200),
      pinned: false,
      current_message_id: lastId || 0,
      inserted_at: isoTime(ss.createdAt),
      updated_at: isoTime(ss.updatedAt),
      messages: msgs
    };
  }


  /* 按官方 schema 的规则自检，尽量在导出阶段就发现不合法数据 */
  function selfCheckOfficial(sessions) {
    var problems = [];
    var TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

    function isTime(v) {
      if (typeof v !== "string" || !TIME_RE.test(v)) return false;
      var d = new Date(v);
      return !isNaN(d.getTime());
    }
    function isCount(v) {
      return typeof v === "number" && isFinite(v) && v >= 0 && Math.floor(v) === v;
    }

    sessions.forEach(function (s, si) {
      if (!s.id || !/^[^/\\]+$/.test(s.id)) problems.push("会话" + si + ": id 非法");
      if (s.title !== null && typeof s.title !== "string") problems.push("会话" + si + ": title 非字符串");
      if (!isCount(s.current_message_id)) problems.push("会话" + si + ": current_message_id 非法");
      if (!isTime(s.inserted_at)) problems.push("会话" + si + ": inserted_at 非法");
      if (!isTime(s.updated_at)) problems.push("会话" + si + ": updated_at 非法");

      (s.messages || []).forEach(function (m) {
        if (!isCount(m.id)) problems.push("会话" + si + " 消息" + m.id + ": id 非法");
        if (m.parent_id !== null && !isCount(m.parent_id)) problems.push("会话" + si + " 消息" + m.id + ": parent_id 非法");
        if (m.role !== "USER" && m.role !== "ASSISTANT") problems.push("会话" + si + " 消息" + m.id + ": role 非法");
        if (!isTime(m.inserted_at)) problems.push("会话" + si + " 消息" + m.id + ": inserted_at 非法");
        if (typeof m.thinking_enabled !== "boolean") problems.push("会话" + si + " 消息" + m.id + ": thinking_enabled 非布尔");
        if (typeof m.search_enabled !== "boolean") problems.push("会话" + si + " 消息" + m.id + ": search_enabled 非布尔");
        if (!isCount(m.accumulated_token_usage)) problems.push("会话" + si + " 消息" + m.id + ": token_usage 非法");

        (m.fragments || []).forEach(function (f, fi) {
          var t = f.type;
          if (["REQUEST", "RESPONSE", "TEMPLATE_RESPONSE"].indexOf(t) === -1 &&
              t !== "THINK") {
            problems.push("会话" + si + " 消息" + m.id + " 片段" + fi + ": 类型 " + t + " 未支持");
          }
          if (typeof f.content !== "string") problems.push("会话" + si + " 消息" + m.id + " 片段" + fi + ": content 非字符串");
        });
      });
    });

    return problems;
  }

  function buildOfficialZip() {
    if (!window.DSZipWriter) throw new Error("缺少 ZIP 模块");

    var files = [];
    files.push({ name: "manifest.json", data: JSON.stringify({ export_format_version: 3 }) });

    // user.json：官方包都有这个文件。内容不使用，但补上更接近官方产物。
    var uid = String((settings && settings.officialUserId) || "").trim();
    if (!uid) {
      // 没填就生成一个稳定的（基于 profile 名字 + 固定盐），每次导出都一样
      uid = stableUuid("deepfish-user-" + (profileOf().name || "User"));
    }
    files.push({
      name: "user.json",
      data: JSON.stringify({
        user_id: uid,
        email: null,
        mobile: null,
        oauth_profiles: null
      })
    });

    var count = 0;
    var index = [];
    var built = [];

    // 官方要求条目顺序：manifest → user → 全部会话 → chat_session_index.json
    (state.sessions || []).forEach(function (ss) {
      var one = buildOfficialSession(ss);
      if (!one.messages.length) return;
      count++;
      built.push(one);
      files.push({
        name: "chat_sessions/" + one.id + ".json",
        data: JSON.stringify(one)
      });
      index.push({
        id: one.id,
        title: one.title,
        pinned: !!one.pinned,
        message_count: one.messages.length,
        inserted_at: one.inserted_at,
        updated_at: one.updated_at
      });
    });

    // 这个索引文件官方导入时是必需的，缺了会报「文件格式错误」
    files.push({
      name: "chat_session_index.json",
      data: JSON.stringify(index)
    });

    var bytes = DSZipWriter.build(files);
    return { blob: new Blob([bytes], { type: "application/zip" }), count: count, sessions: built };
  }

  function doExportOfficial() {
    var pack;
    try {
      pack = buildOfficialZip();
    } catch (e) {
      toast("生成失败：" + (e && e.message ? e.message : e), 3000);
      return;
    }

    if (!pack.count) { toast("没有可以导出的对话", 2200); return; }

    // 自检：有不符合官方 schema 的地方先告诉用户
    try {
      var problems = selfCheckOfficial(pack.sessions || []);
      if (problems.length) {
        console.warn("官方格式自检问题：", problems);
        toast("自检发现 " + problems.length + " 处问题：" + problems[0], 5000);
      }
    } catch (e) { /* 自检失败不影响导出 */ }

    var name = "deepseek_data-" + new Date().toISOString().slice(0, 10) + ".zip";
    exportBlob(pack.blob, name);
    toast("已生成 " + pack.count + " 个对话的官方格式包", 2400);
  }

  function readFileText(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result || "")); };
      reader.onerror = function () { reject(new Error("读取文件失败")); };
      reader.readAsText(file, "utf-8");
    });
  }

  function importBackup(file) {
    if (!file) return;
    readFileText(file).then(function (txt) {
      var obj;
      try { obj = JSON.parse(txt); } catch (e) {
        throw new Error("文件不是有效的 JSON");
      }
      var n = (obj.sessions || obj.conversations || []).length;
      return openModal({
        title: "导入备份",
        message: "备份中包含 " + n + " 个对话。\n\n「合并」会保留现有对话并追加新的；\n「替换」会清空现有对话。",
        okText: "合并导入",
        cancelText: "替换导入"
      }).then(function (val) {
        if (val === null) return null;
        var mode = val === true ? "merge" : "replace";
        return Store.importData(obj, mode).then(function (report) {
          return report;
        });
      });
    }).then(function (report) {
      if (!report) return;
      state = Store.state;
      settings = state.settings;
      applyTheme();
      applyFont();
      renderTopbar();
      renderMessages();
      renderDrawer();
      syncSettingsUI();
      toast("导入完成：新增 " + report.added + " 个，共 " + report.total + " 个对话");
    }).catch(function (err) {
      toast(err.message || "导入失败");
    });
  }

  /* ==================================================================
     事件绑定
     ================================================================== */
  function bindEvents() {
    // 顶栏
    // 菜单键：从搜索/收藏跳转过来时，先当「返回」用
    $("btnMenu").addEventListener("click", function () {
      if (returnTo) {
        var back = returnTo;
        returnTo = null;
        updateMenuButton();
        if (back === "search") openSearch(true);
        else if (back === "favs") openFavs(true);
        return;
      }
      openDrawer();
    });
    $("btnDrawerClose").addEventListener("click", closeDrawer);
    $("scrim").addEventListener("click", closeDrawer);
    $("btnNew").addEventListener("click", function () {
      if (streaming) { toast("正在生成，请先停止"); return; }
      switchToSession(null);
      $input.focus();
    });

    // ---------- 角色设定 ----------
    $("btnPersona").addEventListener("click", function () {
      if (streaming) { toast("正在生成，请先停止"); return; }
      openPersona();
    });
    $("btnPersonaClose").addEventListener("click", closePersona);
    $("personaName").addEventListener("input", function () {
      writePersona("name", this.value.trim());
    });
    $("personaPrompt").addEventListener("input", function () {
      writePersona("prompt", this.value);
    });
    $("personaMemory").addEventListener("input", function () {
      var s = getSession();
      if (!s) return;
      s.memory = this.value;
      Store.save();
    });
    $("btnResetAvatar").addEventListener("click", resetAvatar);

    $("btnPickAvatar").addEventListener("click", function () {
      $("avatarFile").value = "";
      $("avatarFile").click();
    });
    $("avatarFile").addEventListener("change", function () {
      var f = this.files && this.files[0];
      if (f) openCropper(f);
    });

    $("btnCropCancel").addEventListener("click", closeCropper);
    $("btnCropOk").addEventListener("click", confirmCrop);
    $("btnCropAnother").addEventListener("click", function () {
      $("avatarFile").value = "";
      $("avatarFile").click();
    });
    $("cropZoom").addEventListener("input", function () {
      cropState.zoom = parseFloat(this.value) || 1;
      applyCropTransform();
    });

    // 裁剪框拖动
    (function bindCropDrag() {
      var vp = $("cropViewport");
      var dragging = false, sx0 = 0, sy0 = 0, ox0 = 0, oy0 = 0;

      function start(x, y) {
        if (!cropState.img) return;
        dragging = true;
        sx0 = x; sy0 = y;
        ox0 = cropState.ox; oy0 = cropState.oy;
      }
      function move(x, y) {
        if (!dragging) return;
        cropState.ox = ox0 + (x - sx0);
        cropState.oy = oy0 + (y - sy0);
        applyCropTransform();
      }
      function stopDrag() { dragging = false; }

      if (window.PointerEvent) {
        vp.addEventListener("pointerdown", function (e) {
          if (!cropState.img) return;
          start(e.clientX, e.clientY);
          try { vp.setPointerCapture(e.pointerId); } catch (err) { }
          e.preventDefault();
        });
        vp.addEventListener("pointermove", function (e) {
          if (!dragging) return;
          move(e.clientX, e.clientY);
          e.preventDefault();
        });
        vp.addEventListener("pointerup", stopDrag);
        vp.addEventListener("pointercancel", stopDrag);
        vp.addEventListener("lostpointercapture", stopDrag);
      } else {
        // iOS 12 及更早、部分旧 WebView 没有 PointerEvent，退回 touch + mouse
        vp.addEventListener("touchstart", function (e) {
          if (!e.touches || !e.touches.length) return;
          var t = e.touches[0];
          start(t.clientX, t.clientY);
          e.preventDefault();
        }, false);
        vp.addEventListener("touchmove", function (e) {
          if (!dragging || !e.touches || !e.touches.length) return;
          var t = e.touches[0];
          move(t.clientX, t.clientY);
          e.preventDefault();
        }, false);
        vp.addEventListener("touchend", stopDrag, false);
        vp.addEventListener("touchcancel", stopDrag, false);
        vp.addEventListener("mousedown", function (e) {
          start(e.clientX, e.clientY);
          e.preventDefault();
        }, false);
        document.addEventListener("mousemove", function (e) {
          if (dragging) move(e.clientX, e.clientY);
        });
        document.addEventListener("mouseup", stopDrag);
      }
    })();

    // ---------- 输入栏开关 ----------
    $("btnThink").addEventListener("click", function () { toggleChatFlag("thinking"); });
    $("btnSearch").addEventListener("click", function () { toggleChatFlag("webSearch"); });

    // ---------- 自动朗读 ----------
    $("btnAutoRead").addEventListener("click", function () {
      unlockAudio();
      settings.autoRead = !settings.autoRead;
      $("btnAutoRead").setAttribute("aria-pressed", settings.autoRead ? "true" : "false");
      Store.save();
      if (!settings.autoRead) stopSpeaking();
      toast(settings.autoRead ? "已开启自动朗读" : "已关闭自动朗读", 1500);
    });

    // ---------- 附件 ----------
    $("btnAttach").addEventListener("click", function () {
      $("attachFile").value = "";
      $("attachFile").click();
    });
    $("attachFile").addEventListener("change", function () {
      addAttachments(this.files);
    });
    // 点消息里的图片 → 全屏查看
    $messages.addEventListener("click", function (e) {
      var img = e.target.closest ? e.target.closest(".msg-img") : null;
      if (!img) return;
      var src = img.getAttribute("data-img") || img.src;
      if (!src) return;
      $("imgViewerImg").src = src;
      $("imgViewer").hidden = false;
    });

    $("imgViewerClose").addEventListener("click", function () {
      $("imgViewer").hidden = true;
    });

    $("imgViewer").addEventListener("click", function (e) {
      if (e.target === this) this.hidden = true;
    });

    $("attachStrip").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-ai]") : null;
      if (!btn) return;
      var idx = parseInt(btn.getAttribute("data-ai"), 10);
      if (!isNaN(idx)) {
        pendingAttachments.splice(idx, 1);
        renderAttachments();
      }
    });

    // ---------- 导入 ----------
    $("btnImportOpen").addEventListener("click", function () {
      closeDrawer();
      setTimeout(openImport, 150);
    });
    $("btnImportClose").addEventListener("click", closeImport);
    $("btnImportText").addEventListener("click", doImportText);
    $("btnImportUrl").addEventListener("click", doImportUrl);
    $("btnImportConfirm").addEventListener("click", confirmImport);

    $("importPreview").addEventListener("click", function (e) {
      var t = e.target;

      var zipItem = t.closest ? t.closest("[data-zid]") : null;
      if (zipItem) {
        var zid = zipItem.getAttribute("data-zid");
        zipSelected[zid] = !zipSelected[zid];
        renderZipPreview();
        return;
      }

      var allBtn = t.closest ? t.closest("[data-zall]") : null;
      if (allBtn && zipResult) {
        var allOn = zipSelectedCount() === zipResult.conversations.length;
        zipSelected = {};
        if (!allOn) {
          zipResult.conversations.forEach(function (c) { zipSelected[c.id] = true; });
        }
        renderZipPreview();
        return;
      }

      var roleBtn = t.closest ? t.closest("[data-pi]") : null;
      if (roleBtn) {
        var i = parseInt(roleBtn.getAttribute("data-pi"), 10);
        if (previewMsgs[i]) {
          previewMsgs[i].role = previewMsgs[i].role === "user" ? "assistant" : "user";
          renderImportPreview();
        }
        return;
      }
      var delBtn = t.closest ? t.closest("[data-pd]") : null;
      if (delBtn) {
        var j = parseInt(delBtn.getAttribute("data-pd"), 10);
        if (!isNaN(j)) {
          previewMsgs.splice(j, 1);
          renderImportPreview();
        }
      }
    });

    $("btnImportFile").addEventListener("click", function () {
      $("importFileInput").value = "";
      $("importFileInput").click();
    });
    $("importFileInput").addEventListener("change", function () {
      var f = this.files && this.files[0];
      if (f) importFromFile(f);
    });

    $("btnImportZip").addEventListener("click", function () {
      $("importZipInput").value = "";
      $("importZipInput").click();
    });
    $("importZipInput").addEventListener("change", function () {
      var f = this.files && this.files[0];
      if (f) importFromZip(f);
    });

    // ---------- 聊天背景 ----------
    $("btnPickBg").addEventListener("click", function () {
      if (!getSession()) { toast("先发一句话创建对话，再设背景"); return; }
      $("bgFile").value = "";
      $("bgFile").click();
    });
    $("bgFile").addEventListener("change", function () {
      var f = this.files && this.files[0];
      if (f) openCropper(f, "background");
    });
    $("btnClearBg").addEventListener("click", clearBg);

    // ---------- 公告 ----------
    $("btnAgree").addEventListener("click", agreeNotice);

    // ---------- 检查更新 ----------
    $("btnCheckUpdate").addEventListener("click", checkUpdate);

    // 抽屉
    $("sessionList").addEventListener("click", function (e) {
      // 批量模式下：点一下就是勾选 / 取消，不切换对话
      if (bulkMode) {
        var row = e.target.closest ? e.target.closest("[data-sid]") : null;
        if (row) {
          var sid0 = row.getAttribute("data-sid");
          bulkSelected[sid0] = !bulkSelected[sid0];
          if (!bulkSelected[sid0]) delete bulkSelected[sid0];
          renderDrawer();
        }
        return;
      }

      var pinBtn = e.target.closest ? e.target.closest("[data-pin]") : null;
      if (pinBtn) {
        e.stopPropagation();
        togglePin(pinBtn.getAttribute("data-pin"));
        return;
      }

      var delBtn = e.target.closest ? e.target.closest("[data-del]") : null;
      if (delBtn) {
        e.stopPropagation();
        var sid = delBtn.getAttribute("data-del");
        var target = null;
        for (var i = 0; i < state.sessions.length; i++) {
          if (state.sessions[i].id === sid) target = state.sessions[i];
        }
        if (!target) return;
        confirmDialog("删除对话？", "「" + target.title + "」及其中的全部消息将被删除。", "删除")
          .then(function (ok) {
            if (!ok) return;
            // 语音缓存跟着会话一起删
            if (Store.delTts && target.messages) {
              target.messages.forEach(function (tt) {
                (tt.edits || []).forEach(function (ed) {
                  (ed.replies || []).forEach(function (rp) { Store.delTts(rp.id); });
                });
              });
            }

            state.sessions = state.sessions.filter(function (s) { return s.id !== sid; });
            if (state.activeId === sid) state.activeId = state.sessions.length ? state.sessions[0].id : null;
            renderDrawer();
            renderMessages();
            renderTopbar();
            Store.save();
            toast("已删除");
          });
        return;
      }

      var item = e.target.closest ? e.target.closest("[data-sid]") : null;
      if (item) {
        if (streaming) { toast("正在生成，请先停止"); return; }
        switchToSession(item.getAttribute("data-sid"));
      }
    });

    $("sessionList").addEventListener("dblclick", function (e) {
      var item = e.target.closest ? e.target.closest("[data-sid]") : null;
      if (!item) return;
      var sid = item.getAttribute("data-sid");
      var s = null;
      for (var i = 0; i < state.sessions.length; i++) if (state.sessions[i].id === sid) s = state.sessions[i];
      if (!s) return;
      openModal({
        title: "重命名对话",
        message: "",
        input: true,
        value: s.title,
        okText: "保存"
      }).then(function (v) {
        if (!v) return;
        s.title = trimTitle(v);
        s.updatedAt = Date.now();
        renderDrawer();
        renderTopbar();
        Store.save();
      });
    });

    // 设置
    $("btnSettings").addEventListener("click", function () {
      closeDrawer();
      setTimeout(openSettings, 160);
    });
    $("btnSettingsClose").addEventListener("click", closeSettings);

    $("btnToggleKey").addEventListener("click", function () {
      var el = $("setApiKey");
      if (el.type === "password") {
        el.type = "text";
        this.textContent = "隐藏";
      } else {
        el.type = "password";
        this.textContent = "显示";
      }
    });

    $("setApiKey").addEventListener("input", function () {
      settings.apiKey = this.value.trim();
      Store.save();
    });
    $("setBaseUrl").addEventListener("input", function () {
      settings.baseUrl = this.value.trim() || "https://api.deepseek.com";
      Store.save();
    });
    $("setDefName").addEventListener("input", function () {
      settings.defaultPersona.name = this.value.trim();
      Store.save();
    });
    $("setSystem").addEventListener("input", function () {
      settings.defaultPersona.prompt = this.value;
      Store.save();
    });
    $("setCtx").addEventListener("input", function () {
      settings.contextBudget = (parseInt(this.value, 10) || 12) * 10000;
      $("ctxVal").textContent = parseInt(this.value, 10) || 12;
      Store.save();
    });
    $("setTemp").addEventListener("input", function () {
      settings.temperature = parseFloat(this.value);
      $("tempVal").textContent = Number(settings.temperature).toFixed(1);
      Store.save();
    });
    $("setMax").addEventListener("input", function () {
      settings.maxTokens = parseInt(this.value, 10) || 0;
      $("maxVal").textContent = settings.maxTokens > 0 ? settings.maxTokens : "不限";
      Store.save();
    });
    $("setAutoSnap").addEventListener("change", function () {
      settings.autoSnapshot = this.checked;
      Store.save();
    });
    $("setAutoMemory").addEventListener("change", function () {
      settings.autoMemory = this.checked;
      Store.save();
      toast(this.checked ? "已开启自动整理记忆" : "已关闭自动整理记忆", 1600);
    });
    $("setClock").addEventListener("change", function () {
      settings.showClock = this.checked;
      Store.save();
      toast(this.checked ? "模型现在能看到当前时间了" : "已关闭时间提醒", 1800);
    });

    $("setModel").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-v]") : null;
      if (!b) return;
      settings.model = b.getAttribute("data-v");
      markSeg(this, settings.model);

      // 同时应用到当前对话，否则用户切了模型、实际还在用旧的
      var curModel = getSession();
      if (curModel) {
        curModel.chat.model = settings.model;
        curModel.updatedAt = Date.now();
      }

      Store.save();
      renderTopbar();
      toast("已切换到 " + (settings.model === "deepseek-v4-pro" ? "v4-pro" : "flash"), 1600);
    });

    $("setTheme").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-v]") : null;
      if (!b) return;
      settings.theme = b.getAttribute("data-v");
      markSeg(this, settings.theme);
      applyTheme();
      Store.save();
    });

    $("setFont").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-v]") : null;
      if (!b) return;
      settings.fontSize = b.getAttribute("data-v");
      markSeg(this, settings.fontSize);
      applyFont();
      Store.save();
    });

    $("btnTestConn").addEventListener("click", function () {
      var btn = this;
      if (!settings.apiKey) { toast("请先填写 API Key"); return; }
      btn.textContent = "测试中…";
      btn.disabled = true;
      API.testConnection(settings).then(function (r) {
        btn.textContent = "测试连接";
        btn.disabled = false;
        var names = (r.models || []).join("、");
        toast("连接成功！可用模型：" + (names || "deepseek-flash"), 3200);
      }).catch(function (err) {
        btn.textContent = "测试连接";
        btn.disabled = false;
        toast(err.message || "连接失败", 3500);
      });
    });

    // 数据
    $("btnExport").addEventListener("click", showExportDialog);

    if ($("officialUserIdInput")) {
      $("officialUserIdInput").value = settings.officialUserId || "";
      $("officialUserIdInput").addEventListener("input", function () {
        settings.officialUserId = this.value.trim();
        Store.save();
      });
    }
    $("btnExportOfficial").addEventListener("click", function () {
      confirmDialog("导出官方格式？",
        "会生成 DeepSeek 官方 v3 压缩包，可以在官方 App 或网页版的「导入」里恢复这些对话。\n\n只包含对话内容，不含角色卡和背景图。",
        "开始导出").then(function (ok) {
          if (ok) doExportOfficial();
        });
    });
    $("btnImport").addEventListener("click", function () {
      $("fileImport").value = "";
      $("fileImport").click();
    });
    $("fileImport").addEventListener("change", function () {
      importBackup(this.files && this.files[0]);
    });

    $("btnClearAll").addEventListener("click", function () {
      confirmDialog("清空全部数据？", "所有对话、快照和设置都会被删除，且不可恢复。建议先导出备份。", "全部清空")
        .then(function (ok) {
          if (!ok) return;
          Store.clearAll().then(function () {
            state = Store.state;
            settings = state.settings;
            applyTheme();
            applyFont();
            syncSettingsUI();
            renderMessages();
            renderTopbar();
            renderDrawer();
            toast("已清空");
          });
        });
    });

    // 输入
    $input.addEventListener("input", function () {
      autoResize();
      updateSendState();
    });
    $input.addEventListener("focus", function () {
      document.querySelector(".composer-box").classList.add("focus");
      autoScroll = true;
      setTimeout(function () { scrollToBottom(false); }, 260);
    });
    $input.addEventListener("blur", function () {
      document.querySelector(".composer-box").classList.remove("focus");
    });
    // 回车只是换行（手机上容易误触发送），要发送请点右边按钮
    $input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && e.isComposing) return;
    });

    $sendBtn.addEventListener("click", doSend);
    $stopBtn.addEventListener("click", stopGeneration);

    // 消息区事件委托
    $messages.addEventListener("click", function (e) {
      // 长对话分页：加载更早 / 更晚
      var moreBtn = e.target.closest ? e.target.closest("[data-more]") : null;
      if (moreBtn) {
        if (moreBtn.getAttribute("data-more") === "earlier") loadOlder();
        else loadNewer();
        return;
      }

      var actBtn = e.target.closest ? e.target.closest("[data-act]") : null;
      if (actBtn) {
        handleAction(
          actBtn.getAttribute("data-act"),
          actBtn.getAttribute("data-turn"),
          actBtn.getAttribute("data-side"),
          actBtn.getAttribute("data-reply"),
          actBtn.getAttribute("data-ei"),
          actBtn.getAttribute("data-ri")
        );
        return;
      }

      var copyBtn = e.target.closest ? e.target.closest(".code-copy") : null;
      if (copyBtn) {
        var pre = copyBtn.closest("pre");
        var code = pre ? pre.querySelector("code") : null;
        if (code) {
          copyText(code.textContent).then(function () {
            copyBtn.innerHTML = copyBtn.innerHTML.replace("复制", "已复制");
            toast("代码已复制");
            setTimeout(function () {
              copyBtn.innerHTML = copyBtn.innerHTML.replace("已复制", "复制");
            }, 1600);
          });
        }
        return;
      }

      var rHead = e.target.closest ? e.target.closest(".reasoning-head") : null;
      if (rHead) {
        var box = rHead.parentNode;
        box.classList.toggle("open");
        return;
      }

      var chip = e.target.closest ? e.target.closest(".chip") : null;
      if (chip) {
        $input.value = chip.getAttribute("data-prompt") || "";
        autoResize();
        updateSendState();
        doSend();
        return;
      }

      // 原生外壳里点击外链：复制地址，避免 WebView 跳走
      var link = e.target.closest ? e.target.closest("a[href]") : null;
      if (link) {
        if (isNative()) {
          e.preventDefault();
          var href = link.getAttribute("href") || "";
          copyText(href).then(function () {
            toast("链接已复制：" + href.slice(0, 48), 2600);
          }).catch(function () {});
        }
        return;
      }

      var setup = e.target.closest ? e.target.closest("#setupKey") : null;
      if (setup) openSettings();
    });

    // ---------- 搜索 / 收藏 ----------

    // ---------- 唱片箱 ----------
    $("btnDiscBox").addEventListener("click", openDiscBox);

    // ---------- 专辑 ----------
    $("btnDiscAlbums").addEventListener("click", openAlbums);
    $("btnAlbumClose").addEventListener("click", function () { closeSheet("albumSheet"); });
    $("btnAlbumNew").addEventListener("click", openAlbumNew);
    $("btnAlbumNewClose").addEventListener("click", function () { closeSheet("albumNewSheet"); });
    $("btnAlbumCreate").addEventListener("click", createAlbum);

    $("btnAlbumSort").addEventListener("click", function () {
      disc.sortDesc = !disc.sortDesc;
      this.textContent = "全部唱片：" + (disc.sortDesc ? "新的在前" : "旧的在前");
      if (disc.context === "all") {
        disc.cur = 0;
        renderDiscNowPlaying();
        renderDiscList();
      }
      toast(disc.sortDesc ? "新的在前" : "旧的在前", 1400);
    });

    $("albumList").addEventListener("click", function (e) {
      var covBtn = e.target.closest ? e.target.closest("[data-albumcover]") : null;
      if (covBtn) {
        e.stopPropagation();
        editAlbumCover(covBtn.getAttribute("data-albumcover"));
        return;
      }

      var delBtn = e.target.closest ? e.target.closest("[data-albumdel]") : null;
      if (delBtn) {
        e.stopPropagation();
        var aid = delBtn.getAttribute("data-albumdel");
        disc.albums = disc.albums.filter(function (x) { return x.id !== aid; });
        Store.saveAlbums(disc.albums);
        if (disc.context === aid) disc.context = "all";
        renderAlbums();
        toast("专辑已删除", 1400);
        return;
      }

      var item = e.target.closest ? e.target.closest("[data-album]") : null;
      if (!item) return;
      switchAlbum(item.getAttribute("data-album"));
    });

    $("albumEditCoverFile").addEventListener("change", function () {
      var f = this.files && this.files[0];
      this.value = "";
      if (!f) return;
      try { openCropper(f, "albumCover"); } catch (err) { toast("打开裁剪失败", 2000); }
    });

    $("btnAlbumCover").addEventListener("click", function () { $("albumCoverFile").click(); });
    $("albumCoverFile").addEventListener("change", function () {
      var f = this.files && this.files[0];
      this.value = "";
      if (!f) return;
      readImageForDisc(f, 600).then(function (url) {
        albumNew.cover = url;
        if ($("albumCoverPreview")) $("albumCoverPreview").src = url;
      }).catch(function () { toast("封面读取失败", 2000); });
    });

    // 点唱片 → 歌词；再点空白 → 回唱片
    $("discVinyl").addEventListener("click", function (e) {
      e.stopPropagation();
      openLyric();
    });
    $("discPage").addEventListener("click", function (e) {
      if (!lyric.open) return;
      // 点这些区域不触发返回
      if (e.target.closest && e.target.closest(
        ".disc-meta, .disc-tools, .disc-progress, .disc-controls, .disc-head, .disc-drawer, .sheet, .lyric-hint"
      )) return;
      closeLyric();
    });

    // 歌词态点顶部标题也能回去
    $("discHeadTitle").addEventListener("click", function () {
      if (lyric.open) closeLyric();
    });

    // 「译」→ 开关译文显示
    $("btnLyricTrans").addEventListener("click", function (e) {
      e.stopPropagation();
      lyric.showTrans = !lyric.showTrans;
      $("btnLyricTrans").classList.toggle("on", lyric.showTrans);
      renderLyric();
      toast(lyric.showTrans ? "显示译文" : "隐藏译文", 1200);
    });

    // 「…」→ 歌词设置菜单
    $("btnLyricMore").addEventListener("click", function (e) {
      e.stopPropagation();
      openSheet("lyricMenuSheet");
    });

    $("btnLyricMenuClose").addEventListener("click", function () { closeSheet("lyricMenuSheet"); });
    $("btnLyricStampMode").addEventListener("click", startStampMode);
    $("btnLyricTransEdit").addEventListener("click", function () {
      closeSheet("lyricMenuSheet");
      openTransEditor();
    });
    $("lyricBright").addEventListener("input", function () {
      var v = parseInt(this.value, 10) / 100;
      applyLyricBrightness(v);
      settings.lyricBrightness = v;
      Store.save();
    });

    $("btnTransClose").addEventListener("click", function () { closeSheet("transSheet"); });
    $("btnTransSave").addEventListener("click", saveTrans);

    $("lyricBody").addEventListener("click", function (e) {
      if (!lyric.stampMode) return;
      var line = e.target.closest ? e.target.closest("[data-li]") : null;
      if (!line) return;
      e.stopPropagation();
      stampLine(parseInt(line.getAttribute("data-li"), 10));
    });
    $("btnLyricSheetClose").addEventListener("click", closeLeSheet);
    $("btnLyricSave").addEventListener("click", saveLe);

    $("lePlay").addEventListener("click", function (e) {
      e.stopPropagation();
      toggleLePlay();
    });

    $("leSeek").addEventListener("input", function () {
      var a = discAudioEl();
      if (!a.duration) return;
      a.currentTime = this.value / 1000 * a.duration;
      syncLePlayer();
    });

    // 删时间戳 / 补时间戳
    $("leLines").addEventListener("click", function (e) {
      var del = e.target.closest ? e.target.closest("[data-stampdel]") : null;
      if (del) {
        e.stopPropagation();
        var di = parseInt(del.getAttribute("data-stampdel"), 10);
        if (le.rows[di]) le.rows[di].t = -1;
        renderLeLines();
        return;
      }

      var add = e.target.closest ? e.target.closest("[data-stampadd]") : null;
      if (add) {
        e.stopPropagation();
        var ai = parseInt(add.getAttribute("data-stampadd"), 10);
        if (le.rows[ai]) {
          le.rows[ai].t = disc.audio ? disc.audio.currentTime : 0;
          renderLeLines();
        }
      }
    });

    // 行文字
    $("leLines").addEventListener("input", function (e) {
      var inp = e.target.closest ? e.target.closest("[data-letext]") : null;
      if (!inp) return;
      var i = parseInt(inp.getAttribute("data-letext"), 10);
      if (le.rows[i]) le.rows[i].text = inp.value;
    });

    // 整段粘贴 → 重新解析成行
    $("lyricInput").addEventListener("input", function () {
      var rows = parseLrc(this.value);
      if (rows.length) {
        le.rows = rows.map(function (l) { return { t: l.t, text: l.text }; });
        renderLeLines();
      }
    });

    $("lyricBody").addEventListener("click", function (e) {
      var line = e.target.closest ? e.target.closest("[data-li]") : null;
      if (!line) return;
      if (!lyric.stampMode) return;
      stampLine(parseInt(line.getAttribute("data-li"), 10));
    });
    $("btnDiscBack").addEventListener("click", closeDiscBox);

    $("btnDiscList").addEventListener("click", function () {
      var el = $("discList");
      el.hidden = !el.hidden;
      if (!el.hidden) renderDiscList();
    });
    $("btnDiscListClose").addEventListener("click", function () {
      $("discList").hidden = true;
    });

    $("btnDiscPlay").addEventListener("click", toggleDiscPlay);

    $("btnDiscPrev").addEventListener("click", function () {
      var list = ctxList();
      if (list.length < 2) { toggleDiscPlay(); return; }
      playDisc((disc.cur - 1 + list.length) % list.length);
    });

    $("btnDiscNext").addEventListener("click", function () {
      var list = ctxList();
      if (list.length < 2) { toggleDiscPlay(); return; }
      playDisc((disc.cur + 1) % list.length);
    });

    $("discSeek").addEventListener("input", function () {
      var a = discAudioEl();
      if (!a.duration) return;
      a.currentTime = this.value / 1000 * a.duration;
    });

    $("btnDiscAdd").addEventListener("click", openDiscAdd);
    $("btnDiscAddClose").addEventListener("click", function () { closeSheet("discAddSheet"); });

    $("btnPickAudio").addEventListener("click", function () { $("discAudioFile").click(); });
    $("discAudioFile").addEventListener("change", function () {
      var f = this.files && this.files[0];
      if (!f) return;
      var self = this;

      // 网易云 ncm：先解密成原始 mp3 / flac
      if (/\.ncm$/i.test(f.name)) {
        if (!window.NCM) { toast("ncm 解密模块没加载", 2600); return; }

        $("discAudioName").textContent = "正在解密 ncm…";
        f.arrayBuffer().then(function (buf) {
          return NCM.decrypt(buf);
        }).then(function (res) {
          var base = f.name.replace(/\.ncm$/i, "");
          var meta = res.meta || {};

          var title = meta.musicName || base;

          // ncm 里的 artist 可能是 ["名字"] 或 [["名字", id], ...]
          // 多个作者用 / 连接
          var artist = "";
          if (Array.isArray(meta.artist) && meta.artist.length) {
            artist = meta.artist.map(function (x) {
              return Array.isArray(x) ? String(x[0] || "") : String(x || "");
            }).filter(Boolean).join("/");
          } else if (typeof meta.artist === "string") {
            artist = meta.artist;
          }

          var outName = title + "." + res.ext;
          disc.pending.audioFile = new File([res.blob], outName, { type: res.mime });

          var info = "（已从 ncm 解密";
          if (meta.bitrate) info += "，" + Math.round(meta.bitrate / 1000) + "kbps";
          info += "）";

          $("discAudioName").textContent = outName + info;
          if ($("discNameInput") && !$("discNameInput").value) $("discNameInput").value = title;
          if ($("discArtistInput") && !$("discArtistInput").value && artist) $("discArtistInput").value = artist;

          // ncm 里自带的专辑封面（已转成 data URL）
          if (res.cover) {
            disc.pending.cover = res.cover;
            $("discCoverPreview").src = res.cover;
          }
        }).catch(function (err) {
          $("discAudioName").textContent = "ncm 解密失败";
          toast(err && err.message ? err.message : "ncm 解密失败", 3600);
        }).then(function () {
          setTimeout(function () { try { self.value = ""; } catch (e) { } }, 400);
        });
        return;
      }

      // accept 放开了，这里判断一下是不是音频
      var looksAudio = /^audio\//.test(f.type) ||
        /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|weba|wma|ape|aiff|amr|mid|midi)$/i.test(f.name);

      if (!looksAudio) {
        toast("请选择音频文件（这个看起来不是）", 2600);
        return;
      }

      disc.pending.audioFile = f;
      $("discAudioName").textContent = f.name + "（" + (f.size / 1024 / 1024).toFixed(1) + " MB）";

      // 延迟清空：部分安卓 WebView 立刻清空会让下一次选择失效
      setTimeout(function () { try { self.value = ""; } catch (e) { } }, 400);
    });

    $("btnPickCover").addEventListener("click", function () { $("discCoverFile").click(); });
    $("discCoverFile").addEventListener("change", function () {
      var f = this.files && this.files[0];
      if (!f) return;
      var selfC = this;
      // 走裁剪器：1:1 方形，用户可自行调整范围
      try { openCropper(f, "discCover"); } catch (e) { toast("打开裁剪失败", 2200); }
      setTimeout(function () { try { selfC.value = ""; } catch (e) { } }, 400);
    });

    $("btnDiscPickBg").addEventListener("click", function () { $("discBgFile").click(); });
    $("discBgFile").addEventListener("change", function () {
      var f = this.files && this.files[0];
      if (!f) return;
      var selfB = this;
      // 走裁剪器：16:9 横图
      try { openCropper(f, "discBg"); } catch (e) { toast("打开裁剪失败", 2200); } 
      setTimeout(function () { try { selfB.value = ""; } catch (e) { } }, 400);
    });

    $("discAlbumPick").addEventListener("click", function (e) {
      var chip = e.target.closest ? e.target.closest("[data-pickalbum]") : null;
      if (!chip) return;

      var id = chip.getAttribute("data-pickalbum");
      var list = disc.pending.albumIds || (disc.pending.albumIds = []);
      var at = list.indexOf(id);
      if (at === -1) list.push(id);
      else list.splice(at, 1);

      renderAlbumPick(list);
    });

    $("btnDiscSave").addEventListener("click", savePendingDisc);

    $("btnDiscMode").addEventListener("click", cycleDiscMode);
    $("btnDiscLike").addEventListener("click", toggleDiscLike);
    $("btnDiscComment").addEventListener("click", openDiscComments);
    $("btnDiscCommentClose").addEventListener("click", function () {
      $("discComments").hidden = true;
    });
    $("btnDiscCommentSend").addEventListener("click", sendDiscComment);
    $("discCommentBody").addEventListener("click", function (e) {
      var del = e.target.closest ? e.target.closest("[data-dc]") : null;
      if (!del) return;
      e.stopPropagation();

      var item = curDisc();
      if (!item || !item.comments) return;

      var i = parseInt(del.getAttribute("data-dc"), 10);
      if (!item.comments[i]) return;

      confirmDialog("确定要删除这条评论吗？", "只从评论区移除，聊天里的消息不受影响。", "删除")
        .then(function (ok) {
          if (!ok) return;
          if (!item.comments[i]) return;
          item.comments.splice(i, 1);
          Store.saveMusicIndex(disc.list);
          renderDiscComments();
          toast("评论已删除", 1200);
        });
    });

    $("btnInviteComment").addEventListener("click", openInvitePicker);
    $("btnEditProfile").addEventListener("click", openProfileEdit);
    $("btnProfileClose").addEventListener("click", function () { closeSheet("profileSheet"); });
    $("btnProfileSave").addEventListener("click", saveProfile);
    $("btnProfileAvatar").addEventListener("click", function () { $("profileAvatarFile").click(); });
    $("profileAvatarFile").addEventListener("change", function () {
      var f = this.files && this.files[0];
      this.value = "";
      if (!f) return;
      try { openCropper(f, "profile"); } catch (e) { toast("打开裁剪失败", 2000); }
    });
    $("btnInviteClose").addEventListener("click", function () {
      closeSheet("inviteSheet");
      openDiscComments();
    });

    $("inviteList").addEventListener("click", function (e) {
      var it = e.target.closest ? e.target.closest("[data-invite]") : null;
      if (!it) return;
      pickInviteSession(it.getAttribute("data-invite"));
    });

    $("btnInviteSend").addEventListener("click", sendInvite);

    $("btnInviteWriteBack").addEventListener("click", function () {
      closeSheet("inviteWriteSheet");
      openInvitePicker();
    });

    $("btnDiscRecord").addEventListener("click", function () {
      if (disc.recordMode) stopDiscRecord();
      else startDiscRecord();
    });

    $("discListBody").addEventListener("click", function (e) {
      var edit = e.target.closest ? e.target.closest("[data-dedit]") : null;
      if (edit) {
        e.stopPropagation();
        openDiscEdit(edit.getAttribute("data-dedit"));
        return;
      }

      var del = e.target.closest ? e.target.closest("[data-ddel]") : null;
      if (del) {
        e.stopPropagation();
        deleteDisc(del.getAttribute("data-ddel"));
        return;
      }

      var row = e.target.closest ? e.target.closest("[data-di]") : null;
      if (!row) return;
      e.stopPropagation();
      playDisc(parseInt(row.getAttribute("data-di"), 10));
      $("discList").hidden = true;
    });

    // ---------- 批量管理 ----------
    $("btnBulk").addEventListener("click", function () { setBulkMode(!bulkMode); });

    $("bulkBar").addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-bulk]") : null;
      if (!b) return;
      var action = b.getAttribute("data-bulk");
      var ids = Object.keys(bulkSelected).filter(function (k) { return bulkSelected[k]; });
      if (!ids.length) return;

      if (action === "pin") {
        ids.forEach(function (sid) {
          for (var i = 0; i < state.sessions.length; i++) {
            if (state.sessions[i].id === sid) state.sessions[i].pinned = true;
          }
        });
        Store.save();
        setBulkMode(false);
        toast("已置顶 " + ids.length + " 条对话", 1800);
      } else if (action === "del") {
        confirmDialog("删除选中的对话？", "共 " + ids.length + " 条，删除后无法恢复。", "删除")
          .then(function (ok) {
            if (!ok) return;
            state.sessions = state.sessions.filter(function (x) { return ids.indexOf(x.id) === -1; });
            if (ids.indexOf(state.activeId) !== -1) {
              state.activeId = state.sessions.length ? state.sessions[0].id : null;
            }
            Store.save();
            setBulkMode(false);
            renderMessages();
            renderTopbar();
            toast("已删除 " + ids.length + " 条对话", 1800);
          });
      }
    });

    $("btnSearchOpen").addEventListener("click", function () { openSearch(false); });
    $("btnSearchCancel").addEventListener("click", function () {
      closeSearch();
      $("searchInput").value = "";
      $("btnSearchClear").hidden = true;
      // 返回的是对话列表，不是聊天界面
      openDrawer();
    });
    $("btnSearchClear").addEventListener("click", function () {
      $("searchInput").value = "";
      $("btnSearchClear").hidden = true;
      doSearch();
      try { $("searchInput").focus(); } catch (e) { }
    });
    $("searchInput").addEventListener("input", function () {
      var self = this;
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(function () { searchTimer = null; doSearch(); }, 260);
    });
    $("btnSearchMore").addEventListener("click", function () { renderSearch(false); });

    $("searchList").addEventListener("click", function (e) {
      var el = e.target.closest ? e.target.closest("[data-hit]") : null;
      if (!el) return;
      var parts = String(el.getAttribute("data-hit")).split("\u0001");
      jumpToTarget({
        sessionId: parts[0],
        turnId: parts[1],
        side: parts[2],
        editIndex: parseInt(parts[3], 10) || 0,
        replyIndex: parts[4] === "-" ? null : (parseInt(parts[4], 10) || 0)
      }, "search");
    });

    $("btnFavOpen").addEventListener("click", function () { openFavs(false); });
    $("btnFavClose").addEventListener("click", function () {
      closeFavs();
      openDrawer();
    });
    $("btnFavMore").addEventListener("click", function () { renderFavs(false); });

    $("favList").addEventListener("click", function (e) {
      var el = e.target.closest ? e.target.closest("[data-fav]") : null;
      if (!el) return;
      var fid = el.getAttribute("data-fav");
      var list = state.favorites || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === fid) {
          jumpToTarget({
            sessionId: list[i].sessionId,
            turnId: list[i].turnId,
            side: list[i].side,
            editIndex: list[i].editIndex,
            replyIndex: list[i].replyIndex
          }, "favs");
          return;
        }
      }
    });

    // ---------- 返回后刷新菜单图标 ----------
    updateMenuButton();

    // 滚动
    $chat.addEventListener("scroll", onScroll, { passive: true });

    // 手指按在消息区时，滚动就是用户意愿
    $chat.addEventListener("touchstart", function () {
      userTouching = true;
    }, { passive: true });

    $chat.addEventListener("touchmove", function () {
      userTouching = true;
    }, { passive: true });

    $chat.addEventListener("touchend", function () {
      setTimeout(function () { userTouching = false; }, 350);
    }, { passive: true });

    $chat.addEventListener("touchcancel", function () {
      setTimeout(function () { userTouching = false; }, 350);
    }, { passive: true });

    // 滚轮 / 鼠标拖动（桌面调试）
    $chat.addEventListener("wheel", function () {
      userTouching = true;
      setTimeout(function () { userTouching = false; }, 350);
    }, { passive: true });

    // 取消「修改已发送内容」
    $("composerHint").addEventListener("click", function (e) {
      if (!editingTurnId) return;
      e.stopPropagation();
      exitEditing(true);
      toast("已取消修改", 1400);
    });
    $("btnScrollBottom").addEventListener("click", function () {
      autoScroll = true;
      userTouching = false;
      scrollToBottom(false, true);
    });

    // 视口
    window.addEventListener("resize", function () {
      updateViewport();
      if (autoScroll) scrollToBottom(false);
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", function () {
        updateViewport();
        if (autoScroll) scrollToBottom(false);
      });
    }

    // 系统主题
    if (mediaDark && mediaDark.addEventListener) {
      mediaDark.addEventListener("change", function () {
        if (settings.theme === "auto") applyTheme();
      });
    }

    // 返回键：优先关闭浮层
    window.addEventListener("popstate", function () {
      if ($("settingsSheet").classList.contains("open")) {
        closeSettings();
        history.pushState(null, "");
      } else if ($("drawer").classList.contains("open")) {
        closeDrawer();
        history.pushState(null, "");
      }
    });

    // 页面隐藏时保存
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") Store.saveImmediate();
    });
    window.addEventListener("pagehide", function () { Store.saveImmediate(); });
  }

  /* ==================================================================
     角色设置面板
     ================================================================== */
  function openPersona() {
    var t = personaTarget();
    var s = getSession();
    $("personaName").value = t.persona.name;
    $("personaPrompt").value = t.persona.prompt;
    $("personaAvatar").src = avatarOf(t.persona);
    $("personaMemory").value = s ? (s.memory || "") : "";
    $("personaMemory").disabled = !s;
    $("personaScope").textContent = t.isDefault ? "新对话默认" : "仅当前对话";
    $("personaSheet").setAttribute("aria-hidden", "false");
    $("personaSheet").classList.add("open");
  }

  function closePersona() {
    $("personaSheet").classList.remove("open");
    $("personaSheet").setAttribute("aria-hidden", "true");
    var st = $chat.scrollTop;
    renderMessages();
    $chat.scrollTop = st;
    renderTopbar();
  }

  function writePersona(field, value) {
    var t = personaTarget();
    if (t.session) t.session.persona[field] = value;
    else settings.defaultPersona[field] = value;
    Store.save();
    renderTopbar();
  }

  function resetAvatar() {
    var t = personaTarget();
    if (t.session) t.session.persona.avatar = "";
    else settings.defaultPersona.avatar = "";
    Store.save();
    $("personaAvatar").src = DEFAULT_AVATAR;
    renderTopbar();
    toast("已恢复默认头像");
  }

  /* ==================================================================
     头像裁剪
     ================================================================== */
  var cropState = { img: null, zoom: 1, ox: 0, oy: 0, baseScale: 1, vw: 300, vh: 300 };
  var cropMode = "avatar";

  function openCropper(file, mode) {
    cropMode = (mode === "background") ? "background"
      : (mode === "discCover") ? "discCover"
      : (mode === "discBg") ? "discBg"
      : (mode === "albumCover") ? "albumCover"
      : (mode === "profile") ? "profile"
      : "avatar";

    var cropTitles = {
      avatar: "调整头像",
      background: "调整聊天背景",
      discCover: "调整唱片图片",
      discBg: "调整唱片背景",
      albumCover: "调整专辑封面",
      profile: "调整我的头像"
    };
    if ($("cropTitle")) $("cropTitle").textContent = cropTitles[cropMode] || "调整图片";

    // 先定取景框尺寸（背景是竖屏矩形，头像是不带圆角的方形）
    var vp = $("cropViewport");

    if (cropMode === "discBg") {
      // 唱片背景：竖屏矩形（和手机屏幕一致）
      vp.classList.add("rect");
      var bmaxW = Math.min(window.innerWidth * 0.62, 260);
      var bmaxH = window.innerHeight * 0.5;
      var bratio = 1.55;                       // 常见手机竖屏比例
      var bw = bmaxW;
      var bh = bw * bratio;
      if (bh > bmaxH) { bh = bmaxH; bw = bh / bratio; }
      vp.style.width = Math.round(bw) + "px";
      vp.style.height = Math.round(bh) + "px";
    } else if (cropMode === "discCover" || cropMode === "albumCover" || cropMode === "profile") {
      // 唱片/专辑封面：正方形（同头像）
      vp.classList.remove("rect");
      vp.style.width = "";
      vp.style.height = "";
    } else if (cropMode === "background") {
      vp.classList.add("rect");
      var ratio = $chat.clientHeight / Math.max(1, $chat.clientWidth);
      ratio = Math.min(2.3, Math.max(1.2, ratio || 1.8));
      var maxW = Math.min(window.innerWidth * 0.6, 260);
      var maxH = window.innerHeight * 0.5;
      var w = maxW;
      var h = w * ratio;
      if (h > maxH) { h = maxH; w = h / ratio; }
      vp.style.width = Math.round(w) + "px";
      vp.style.height = Math.round(h) + "px";
    } else {
      vp.classList.remove("rect");
      vp.style.width = "";
      vp.style.height = "";
    }

    var reader = new FileReader();
    reader.onload = function (e) {
      var el = $("cropImg");
      // 关键：直接加载到页面里的 <img> 上（不能新建 Image 却不插入 DOM）
      el.onload = function () {
        cropState.img = el;
        cropState.zoom = 1;
        cropState.ox = 0;
        cropState.oy = 0;

        cropState.vw = vp.clientWidth || 300;
        cropState.vh = vp.clientHeight || 300;
        var iw = el.naturalWidth || 1;
        var ih = el.naturalHeight || 1;
        // 用较短边填满（cover），保证任何比例都能盖住取景框
        cropState.baseScale = Math.max(cropState.vw / iw, cropState.vh / ih);

        $("cropZoom").value = 1;
        applyCropTransform();
        $("cropper").setAttribute("aria-hidden", "false");
        $("cropper").classList.add("open");
      };
      el.onerror = function () { toast("这张图片读取失败，换一张试试"); };
      el.src = e.target.result;
    };
    reader.onerror = function () { toast("图片读取失败"); };
    reader.readAsDataURL(file);
  }

  function applyCropTransform() {
    var st = cropState;
    if (!st.img) return;
    var iw = st.img.naturalWidth || 1;
    var ih = st.img.naturalHeight || 1;
    var s = st.baseScale * st.zoom;
    var dw = iw * s;
    var dh = ih * s;

    // 图片必须始终盖满裁剪框
    var maxX = Math.max(0, (dw - st.vw) / 2);
    var maxY = Math.max(0, (dh - st.vh) / 2);
    st.ox = Math.max(-maxX, Math.min(maxX, st.ox));
    st.oy = Math.max(-maxY, Math.min(maxY, st.oy));

    var left = (st.vw - dw) / 2 + st.ox;
    var top = (st.vh - dh) / 2 + st.oy;
    $("cropImg").style.transform =
      "translate(" + left + "px," + top + "px) scale(" + s + ")";
  }

  function closeCropper() {
    $("cropper").classList.remove("open");
    $("cropper").setAttribute("aria-hidden", "true");
  }

  function confirmCrop() {
    var st = cropState;
    if (!st.img) return;

    var isBg = cropMode === "background";
    var isDiscCover = cropMode === "discCover";
    var isDiscBg = cropMode === "discBg";

    // 头像 256；聊天背景 720 宽竖图；唱片封面 512 方形；唱片背景 1280×720
    var W, H;
    if (isDiscBg) { W = 720; H = 1120; }
    else if (isDiscCover || cropMode === "albumCover" || cropMode === "profile") { W = 512; H = 512; }
    else if (isBg) { W = 720; H = Math.round(W * (st.vh / Math.max(1, st.vw))); }
    else { W = 256; H = 256; }

    var canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);

    var s = st.baseScale * st.zoom;
    var iw = st.img.naturalWidth || 1;
    var ih = st.img.naturalHeight || 1;
    var dw = iw * s;
    var dh = ih * s;
    var left = (st.vw - dw) / 2 + st.ox;
    var top = (st.vh - dh) / 2 + st.oy;

    var sx = -left / s;
    var sy = -top / s;
    var sw = st.vw / s;
    var sh = st.vh / s;

    try {
      ctx.drawImage(st.img, sx, sy, sw, sh, 0, 0, W, H);
    } catch (e) {
      toast("裁剪失败，换一张图片试试");
      return;
    }

    var dataUrl;
    try {
      dataUrl = canvas.toDataURL("image/jpeg", isBg ? 0.82 : 0.86);
    } catch (e) {
      toast("图片处理失败");
      return;
    }

    if (cropMode === "profile") {
      closeCropper();
      profileEdit.avatar = dataUrl;
      if ($("profileAvatarPreview")) $("profileAvatarPreview").src = dataUrl;
      return;
    }

    if (cropMode === "albumCover") {
      closeCropper();
      var alb = albumById(albumEditingId);
      if (alb) {
        alb.cover = dataUrl;
        Store.saveAlbums(disc.albums);
        renderAlbums();
        toast("专辑封面已更新", 1400);
      }
      albumEditingId = null;
      return;
    }

    if (isDiscCover || isDiscBg) {
      closeCropper();
      if (isDiscCover) {
        disc.pending.cover = dataUrl;
        if ($("discCoverPreview")) $("discCoverPreview").src = dataUrl;
        dominantColor(dataUrl).then(function (col) {
          if (col) disc.pending.color = col;
        });
      } else {
        disc.pending.bg = dataUrl;
        if ($("discBgPreview")) $("discBgPreview").src = dataUrl;
      }
      return;
    }

    if (isBg) {
      var s0 = getSession();
      if (!s0) { toast("先发一句话创建对话，再设背景"); closeCropper(); return; }
      s0.background = dataUrl;
      s0.updatedAt = Date.now();
      Store.save();
      applyChatBackground(s0);
      renderBgPreview();
      closeCropper();
      toast("背景已更新");
      return;
    }

    var t = personaTarget();
    if (t.session) t.session.persona.avatar = dataUrl;
    else settings.defaultPersona.avatar = dataUrl;

    Store.save();
    $("personaAvatar").src = dataUrl;
    renderTopbar();
    closeCropper();
    toast("头像已更新");
  }

  /* ==================================================================
     输入栏：深度思考 / 智能搜索 开关
     ================================================================== */
  function chatFlags() {
    var s = getSession();
    if (s) {
      if (!s.chat) s.chat = { thinking: false, webSearch: false, model: "" };
      return s.chat;
    }
    if (!settings.defaultChat) settings.defaultChat = { thinking: false, webSearch: false };
    return settings.defaultChat;
  }

  function syncComposerState() {
    var s = getSession();
    var isFlash = API.modelOf(s, settings) === "deepseek-flash";
    var f = chatFlags();
    // 两个按钮始终显示：v4-pro 也支持深度思考，
    // 只是不支持联网搜索——那种情况置灰并给提示，而不是让它凭空消失。
    $("btnThink").style.display = "";
    $("btnSearch").style.display = "";
    $("btnSearch").classList.toggle("disabled", !isFlash);
    $("btnThink").setAttribute("aria-pressed", f.thinking ? "true" : "false");
    $("btnSearch").setAttribute("aria-pressed", f.webSearch ? "true" : "false");
  }

  function toggleChatFlag(flag) {
    var s = getSession();
    // v4-pro 不提供联网搜索，直接提示而不是静默失效
    if (flag === "webSearch" && API.modelOf(s, settings) === "deepseek-v4-pro") {
      toast("v4-pro 不支持联网搜索，要用搜索请切回 flash", 2600);
      return;
    }

    var f = chatFlags();
    f[flag] = !f[flag];
    Store.save();
    syncComposerState();
    if (s) { s.updatedAt = Date.now(); renderTopbar(); }
    if (flag === "thinking") toast(f.thinking ? "已开启深度思考" : "已关闭深度思考", 1200);
    else toast(f.webSearch ? "已开启智能搜索" : "已关闭智能搜索", 1200);
  }

  /* ==================================================================
     附件：图片与文本文件
     ================================================================== */
  var pendingAttachments = [];

  function compressImage(file, maxSide, quality) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function (e) {
        var img = new Image();
        img.onload = function () {
          var w = img.width, h = img.height;
          var cw, ch;

          // 长截图（高度远大于宽度，例如外卖列表、聊天记录）：
          // 不能再按「最长边」缩放，否则宽度会被压成几十像素，字全糊。
          // 改成锁宽度、放开高度，保住文字清晰度。
          if (h > w * 2.2) {
            var maxW = 1240;
            var sw = Math.min(1, maxW / w);
            cw = Math.max(1, Math.round(w * sw));
            ch = Math.max(1, Math.round(h * sw));

            var maxH = 8000;
            if (ch > maxH) {
              var sh = maxH / ch;
              cw = Math.max(1, Math.round(cw * sh));
              ch = maxH;
            }
          } else {
            var scale = Math.min(1, (maxSide || 1400) / Math.max(w, h));
            cw = Math.max(1, Math.round(w * scale));
            ch = Math.max(1, Math.round(h * scale));
          }

          // 官方硬限制：宽高都不能超过 8192 像素，超了会直接报错
          var HARD = 8192;
          if (cw > HARD || ch > HARD) {
            var shr = Math.min(HARD / cw, HARD / ch);
            cw = Math.max(1, Math.round(cw * shr));
            ch = Math.max(1, Math.round(ch * shr));
          }
          var canvas = document.createElement("canvas");
          canvas.width = cw;
          canvas.height = ch;
          var ctx = canvas.getContext("2d");
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          try {
            var q = (h > w * 2.2) ? 0.92 : (quality || 0.85);
            resolve(canvas.toDataURL("image/jpeg", q));
          } catch (err) { reject(err); }
        };
        img.onerror = reject;
        img.src = e.target.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }


  /* ---------- docx 正文提取（docx 本质是 zip，正文在 word/document.xml） ---------- */
  function bytesToUtf8(bytes) {
    try {
      if (window.TextDecoder) return new TextDecoder("utf-8").decode(bytes);
    } catch (e) { }
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    try { return decodeURIComponent(escape(out)); } catch (e2) { return out; }
  }

  function decodeXmlEntities(str) {
    return String(str)
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, "\"")
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(parseInt(n, 10)); })
      .replace(/&amp;/g, "&");
  }

  function docxToText(file) {
    return file.arrayBuffer().then(function (buf) {
      return DSZip.unzipAll(buf);
    }).then(function (entries) {
      var raw = entries["word/document.xml"];
      if (!raw) throw new Error("这不是有效的 docx 文件");

      var xml = bytesToUtf8(raw);
      var lines = [];

      // 按段落切，每段把 <w:t> 里的文字拼起来
      var paras = xml.split(/<\/w:p>/);
      for (var i = 0; i < paras.length; i++) {
        var p = paras[i];
        // 表格单元格、换行
        p = p.replace(/<w:tab[^>]*\/>/g, "\t").replace(/<w:br[^>]*\/>/g, "\n");

        var text = "";
        var re = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
        var m;
        while ((m = re.exec(p)) !== null) text += m[1];

        text = decodeXmlEntities(text);
        if (text.trim()) lines.push(text);
      }

      var result = lines.join("\n").trim();
      if (!result) throw new Error("这个 docx 里没有可读的文字");
      return result;
    });
  }

  /* 判断是不是二进制：前 512 字节里控制字符太多就当二进制 */
  function looksBinary(bytes) {
    var n = Math.min(bytes.length, 512);
    if (!n) return false;

    var bad = 0;
    for (var i = 0; i < n; i++) {
      var b = bytes[i];
      if (b === 0) return true;                       // NUL 基本可以断定是二进制
      if (b < 7 || (b > 13 && b < 32)) bad++;
    }
    return bad / n > 0.1;
  }

  function readTextSafe(file) {
    return file.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      if (looksBinary(bytes)) {
        throw new Error("「" + file.name + "」看起来是二进制文件，暂时读不了");
      }
      return bytesToUtf8(bytes);
    });
  }

  /* 把图片转成附件项。超长图（>6000 高）会按长度切成多张，
     每张最多 4000 高（远低于接口 4096/8192 的限制，保证文字清晰），
     相邻两张重叠 30 像素，避免正好切断一行字。 */
  function sliceImageFile(file) {
    return new Promise(function (resolve) {
      var reader = new FileReader();

      reader.onload = function (e) {
        var img = new Image();

        img.onload = function () {
          var w = img.width;
          var h = img.height;

          // 不算长的图：照常压缩，显示和发送用同一张
          if (h <= 6000) {
            compressImage(file, 1400, 0.85).then(function (url) {
              resolve([{ type: "image", name: file.name, dataUrl: url, sendImages: [url], imgW: w, imgH: h, text: "" }]);
            }).catch(function () { resolve([]); });
            return;
          }

          var SEG = 4000;
          var n = Math.min(6, Math.ceil(h / SEG));
          var segH = Math.ceil(h / n);

          // 宽度也要收一收，太宽的截图同样会超限
          var tw = Math.min(w, 1240);
          var scale = tw / w;

          var parts = [];
          for (var i = 0; i < n; i++) {
            var y0 = i * segH;
            var top = Math.max(0, y0 - (i > 0 ? 30 : 0));
            var bot = Math.min(h, y0 + segH + (i < n - 1 ? 30 : 0));
            var sh = bot - top;
            if (sh <= 0) continue;

            var cw = Math.max(1, Math.round(w * scale));
            var ch = Math.max(1, Math.round(sh * scale));

            var cv = document.createElement("canvas");
            cv.width = cw;
            cv.height = ch;
            var cx = cv.getContext("2d");
            cx.fillStyle = "#fff";
            cx.fillRect(0, 0, cw, ch);
            cx.drawImage(img, 0, top, w, sh, 0, 0, cw, ch);

            try {
              parts.push(cv.toDataURL("image/jpeg", 0.92));
            } catch (err) { }
          }

          if (!parts.length) { resolve([]); return; }

          // 显示给用户的：整张缩略图（宽 720，省空间也省存储）
          var pw = Math.max(1, Math.round(w * (720 / w)));
          var ph = Math.max(1, Math.round(h * (720 / w)));
          var preview = "";
          try {
            var pv = document.createElement("canvas");
            pv.width = pw;
            pv.height = ph;
            var pctx = pv.getContext("2d");
            pctx.fillStyle = "#fff";
            pctx.fillRect(0, 0, pw, ph);
            pctx.drawImage(img, 0, 0, w, h, 0, 0, pw, ph);
            preview = pv.toDataURL("image/jpeg", 0.86);
          } catch (e) {
            preview = parts[0];
          }

          var note = "\n\n【这张截图太长，已按从上到下切成 " + parts.length +
            " 张连续的图片，请按 1 → " + parts.length + " 的顺序阅读】";

          // 只生成一个附件：界面显示 preview，发送时用 parts
          resolve([{
            type: "image",
            name: file.name,
            dataUrl: preview,
            sendImages: parts,
            sendNote: note,
            imgW: w,
            imgH: h,
            text: ""
          }]);
        };

        img.onerror = function () { resolve([]); };
        img.src = e.target.result;
      };

      reader.onerror = function () { resolve([]); };
      reader.readAsDataURL(file);
    });
  }

  /* 实际发给模型的图片（超长图是切开的版本，界面只显示一整张） */
  function collectSendImages(atts) {
    var out = [];
    (atts || []).forEach(function (x) {
      if (!x || x.type !== "image") return;
      if (x.sendImages && x.sendImages.length) out = out.concat(x.sendImages);
      else if (x.dataUrl) out.push(x.dataUrl);
    });
    return out;
  }

  function collectImageSizes(atts) {
    return (atts || []).filter(function (x) { return x && x.type === "image"; })
      .map(function (x) { return { w: x.imgW || 0, h: x.imgH || 0 }; });
  }

  /* 只发给模型的说明文字，界面上不显示 */
  function collectSendNote(atts) {
    var notes = [];
    (atts || []).forEach(function (x) {
      if (x && x.sendNote) notes.push(x.sendNote);
    });
    return notes.join("");
  }

  function addAttachments(files) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;

    var jobs = list.map(function (f) {
      if (/^image\//.test(f.type)) {
        return sliceImageFile(f);
      }
      if (/\.docx$/i.test(f.name)) {
        return docxToText(f).then(function (txt) {
          return { type: "file", name: f.name, dataUrl: "", text: String(txt).slice(0, 200000) };
        }).catch(function (err) {
          toast(err && err.message ? err.message : "读取 docx 失败", 2600);
          return null;
        });
      }

      return readTextSafe(f).then(function (txt) {
        return { type: "file", name: f.name, dataUrl: "", text: String(txt).slice(0, 200000) };
      }).catch(function (err) {
        if (err && err.message) toast(err.message, 2800);
        return null;
      });
    });

    Promise.all(jobs).then(function (groups) {
      var added = 0;
      groups.forEach(function (g) {
        if (!g) return;
        var list = Array.isArray(g) ? g : [g];
        list.forEach(function (it) {
          if (it) { pendingAttachments.push(it); added++; }
        });
      });
      renderAttachments();
      if (added) toast("已添加 " + added + " 个附件", 1400);
      else toast("这些文件读不了，换个文本/代码文件试试", 2400);
    });
  }

  function renderAttachments() {
    var strip = $("attachStrip");
    if (!pendingAttachments.length) {
      strip.hidden = true;
      strip.innerHTML = "";
      $("btnAttach").classList.remove("has-items");
      updateSendState();
      return;
    }
    strip.hidden = false;
    $("btnAttach").classList.add("has-items");

    var html = "";
    pendingAttachments.forEach(function (a, i) {
      if (a.type === "image") {
        html += '<div class="attach-item"><img src="' + esc(a.dataUrl) + '" alt="">' +
          '<button class="attach-del" type="button" data-ai="' + i + '">×</button></div>';
      } else {
        var ext = (String(a.name).split(".").pop() || "FILE").slice(0, 4);
        html += '<div class="attach-item"><span class="file-ext">' + esc(ext) + '</span>' +
          '<button class="attach-del" type="button" data-ai="' + i + '">×</button></div>';
      }
    });
    strip.innerHTML = html;
    updateSendState();
  }

  function clearAttachments() {
    pendingAttachments = [];
    renderAttachments();
  }

  /* ==================================================================
     朗读（TTS，tide = 暗潮）
     ================================================================== */
  var playingAudio = null;
  var playingId = null;

  function stopSpeaking() {
    if (playingAudio) {
      try { playingAudio.pause(); } catch (e) { }
      playingAudio = null;
    }
    playingId = null;
    updateSpeakButtons();
  }

  function updateSpeakButtons() {
    var btns = document.querySelectorAll('[data-act="speak"]');
    for (var i = 0; i < btns.length; i++) {
      var turn = findTurn(btns[i].getAttribute("data-turn"));
      var rep = turn ? findReply(turn.turn, null) : null;
      btns[i].classList.toggle("playing", !!rep && rep.id === playingId);
    }
  }

  /* iOS 要求音频必须由用户手势「解锁」一次，否则后续 play() 会被拒绝 */
  var audioUnlocked = false;
  function unlockAudio() {
    if (audioUnlocked) return;
    try {
      var a = new Audio();
      a.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";
      a.volume = 0.01;
      var p = a.play();
      if (p && p.then) {
        p.then(function () {
          audioUnlocked = true;
          try { a.pause(); } catch (e) { }
        }).catch(function () { });
      }
    } catch (e) { }
  }

  /* 当前所有回复的 id，用来清理没主的语音缓存 */
  function allReplyIds() {
    var ids = [];
    (state.sessions || []).forEach(function (ss) {
      (ss.messages || []).forEach(function (tt) {
        (tt.edits || []).forEach(function (ed) {
          (ed.replies || []).forEach(function (rp) {
            if (rp && rp.id) ids.push(rp.id);
          });
        });
      });
    });
    return ids;
  }

  /* 播放一段音频 Blob */
  function playTtsBlob(blob, id) {
    var url = URL.createObjectURL(blob);
    var audio = new Audio(url);
    playingAudio = audio;
    playingId = id;
    audio.onended = function () { stopSpeaking(); };
    audio.onerror = function () { toast("播放失败"); stopSpeaking(); };
    audio.play().then(function () {
      updateSpeakButtons();
      toast("正在朗读", 1200);
    }).catch(function () {
      toast("系统拦截了播放，请再点一次喇叭");
      stopSpeaking();
    });
  }

  function speakReply(reply) {
    unlockAudio();
    if (!reply) return;

    var id = reply.id;
    if (playingId === id) { stopSpeaking(); return; }
    stopSpeaking();

    var text = plainPreview(String(reply.content || "").slice(0, 12000));
    if (!text) { toast("这条消息没有可朗读的内容"); return; }

    // 先找缓存：合成过的直接播，不花钱也不再等
    Store.getTts(id).then(function (cached) {
      if (cached) {
        playTtsBlob(cached, id);
        return;
      }

      if (!settings.apiKey) { toast("请先填写 API Key"); return; }

      toast("正在合成语音…", 1800);
      API.tts(text, settings.ttsVoice || "tide", settings).then(function (blob) {
        Store.putTts(id, blob);   // 存下来，下次秒播
        playTtsBlob(blob, id);
      }).catch(function (err) {
        toast(err && err.message ? err.message : "朗读失败", 3200);
      });
    });
  }

  /* ==================================================================
     聊天背景
     ================================================================== */
  function renderBgPreview() {
    var s = getSession();
    var el = $("bgPreview");
    if (s && s.background) {
      el.style.backgroundImage = 'url("' + s.background + '")';
      el.textContent = "";
    } else {
      el.style.backgroundImage = "";
      el.textContent = "当前使用默认背景";
    }
  }

  function applyBgFromFile(file) {
    var s = getSession();
    if (!s) { toast("先发一句话创建对话，再设背景"); return; }
    compressImage(file, 1600, 0.82).then(function (url) {
      s.background = url;
      s.updatedAt = Date.now();
      Store.save();
      applyChatBackground(s);
      renderBgPreview();
      toast("背景已更换");
    }).catch(function () { toast("图片处理失败"); });
  }

  function clearBg() {
    var s = getSession();
    if (!s) return;
    s.background = "";
    Store.save();
    applyChatBackground(s);
    renderBgPreview();
    toast("已恢复默认背景");
  }

  /* ==================================================================
     导入 DeepSeek 对话
     ================================================================== */
  function openImport() {
    $("importSheet").setAttribute("aria-hidden", "false");
    $("importSheet").classList.add("open");
  }

  function closeImport() {
    $("importSheet").classList.remove("open");
    $("importSheet").setAttribute("aria-hidden", "true");
    previewMsgs = [];
    importMode = "msgs";
    zipResult = null;
    zipSelected = {};
    renderImportPreview();
  }

  function htmlToText(html) {
    var box = document.createElement("div");
    box.innerHTML = html;
    ["script", "style", "noscript"].forEach(function (tag) {
      var els = box.getElementsByTagName(tag);
      while (els.length) els[0].parentNode.removeChild(els[0]);
    });
    return (box.textContent || "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n");
  }

  var USER_RE = /^(你|用户|user|human|我)$/i;
  var AI_RE = /^(deepseek|助手|assistant|ai|模型|gpt)$/i;

  function parseImported(raw) {
    var lines = String(raw || "").replace(/\r\n?/g, "\n").split("\n");
    var msgs = [];
    var cur = null;
    var buf = [];

    function flush() {
      var body = buf.join("\n").trim();
      if (cur && body) msgs.push({ role: cur, content: body });
      buf = [];
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var t = line.trim();

      // 形如 "你：" / "DeepSeek:" 的行
      var m = /^(你|用户|user|human|我|deepseek|助手|assistant|ai|模型|gpt)\s*[：:]\s*(.*)$/i.exec(t);
      if (m) {
        var r = USER_RE.test(m[1]) ? "user" : "assistant";
        if (r !== cur) { flush(); cur = r; }
        if (m[2]) buf.push(m[2]);
        continue;
      }

      // 整行只是角色名
      if (USER_RE.test(t)) { if (cur !== "user") { flush(); cur = "user"; } continue; }
      if (AI_RE.test(t)) { if (cur !== "assistant") { flush(); cur = "assistant"; } continue; }

      if (!cur) cur = "user";
      buf.push(line);
    }
    flush();

    // 兜底：没有任何标记时，按空行交替切分
    if (msgs.length < 2) {
      var blocks = String(raw).split(/\n\s*\n+/).map(function (x) { return x.trim(); }).filter(Boolean);
      if (blocks.length >= 2) {
        msgs = blocks.map(function (b, i) {
          return { role: i % 2 === 0 ? "user" : "assistant", content: b };
        });
      }
    }
    return msgs;
  }

  /* 把 ZIP 解析出来的「回合 + 变体」转成 DeepFish 的消息结构 */
  function zipTurnsToMessages(turns, baseTs) {
    return (turns || []).map(function (t, ti) {
      var ts = baseTs + ti * 1000;

      return {
        id: t.id,
        role: "user",
        createdAt: ts,
        activeEdit: 0,
        branch: t.branch ? {
          turnId: t.branch.turnId,
          editIndex: t.branch.editIndex || 0,
          replyIndex: t.branch.replyIndex || 0
        } : null,
        edits: (t.edits || []).map(function (e, ei) {
          var text = e.text || "";
          if (!text && e.names && e.names.length) {
            text = "[" + e.names.join("、") + "]";
          }

          var reps = (e.replies || []).map(function (r, ri) {
            return {
              id: t.id + "_e" + ei + "_r" + ri,
              content: r.content || "",
              reasoning: r.reasoning || "",
              createdAt: ts + ri
            };
          });
          if (!reps.length) {
            reps = [{ id: t.id + "_e" + ei + "_r0", content: "", reasoning: "", createdAt: ts }];
          }

          return {
            id: t.id + "_e" + ei,
            text: text,
            createdAt: ts,
            images: [],
            files: [],
            replies: reps,
            activeReply: 0
          };
        })
      };
    });
  }

  /* 把扁平的 {role, content} 列表转成「回合 + 回复」结构，并串好分支链 */
  function buildTurnsFromFlat(msgs, baseTs) {
    var turns = [];
    var cur = null;

    (msgs || []).forEach(function (m, i) {
      var ts = baseTs + i * 1000;

      if (m.role === "assistant") {
        if (!cur) return;   // 没有对应用户消息的回复，跳过
        var ed = cur.edits[0];
        var rep = {
          id: Store.uid("r"),
          content: m.content || "",
          reasoning: m.reasoning || "",
          createdAt: ts
        };
        if (ed.replies.length === 1 && !ed.replies[0].content) {
          ed.replies[0] = rep;
        } else {
          ed.replies.push(rep);
        }
        ed.activeReply = ed.replies.length - 1;
        return;
      }

      // 只发了图片 / 文件的提问，用文件名占位，不然气泡是空的
      var textVal = m.content || "";
      if (!textVal && Array.isArray(m.fileNames) && m.fileNames.length) {
        textVal = "[" + m.fileNames.join("、") + "]";
      }

      cur = {
        id: Store.uid("u"),
        role: "user",
        createdAt: ts,
        activeEdit: 0,
        branch: null,
        edits: [{
          id: Store.uid("e"),
          text: textVal,
          createdAt: ts,
          images: Array.isArray(m.images) ? m.images : [],
          files: Array.isArray(m.files) ? m.files : [],
          replies: [{ id: Store.uid("r"), content: "", reasoning: "", createdAt: ts }],
          activeReply: 0
        }]
      };
      turns.push(cur);
    });

    // 串成分支链，这样以后改历史消息时后续能正确隐藏
    for (var b = 1; b < turns.length; b++) {
      var prevTurn = turns[b - 1];
      var prevEdit = prevTurn.edits[prevTurn.activeEdit || 0];
      turns[b].branch = {
        turnId: prevTurn.id,
        editIndex: prevTurn.activeEdit || 0,
        replyIndex: prevEdit ? (prevEdit.activeReply || 0) : 0
      };
    }

    return turns;
  }

  function importAsSession(msgs, titlePrefix) {
    if (!msgs || !msgs.length) { toast("没解析出对话内容"); return; }

    var d = settings.defaultPersona || {};
    var s = createSession();
    s.persona.name = String(d.name || DEFAULT_NAME).trim() || DEFAULT_NAME;
    s.persona.prompt = d.prompt || "";
    s.persona.avatar = d.avatar || "";

    var now = Date.now();
    s.messages = buildTurnsFromFlat(msgs, now);

    var firstUser = msgs.filter(function (m) { return m.role === "user"; })[0];
    s.title = (titlePrefix || "导入 · ") + trimTitle(firstUser ? firstUser.content : "对话");
    s.updatedAt = Date.now();

    renderMessages();
    renderTopbar();
    renderDrawer();
    Store.save();
    scrollToBottom(false);
    var noPersona = !String((settings.defaultPersona || {}).prompt || "").trim();
    toast(noPersona
      ? "已导入 " + msgs.length + " 条 · 还没有角色设定，点顶栏头像设置一下"
      : "已导入 " + msgs.length + " 条消息", noPersona ? 3600 : 1800);
  }

  var previewMsgs = [];
  var importMode = "msgs";
  var zipResult = null;
  var zipSelected = {};

  function fmtDay(ts) {
    var d = new Date(ts || Date.now());
    return (d.getMonth() + 1) + "月" + d.getDate() + "日";
  }

  function zipSelectedCount() {
    if (!zipResult) return 0;
    var n = 0;
    zipResult.conversations.forEach(function (c) {
      if (zipSelected[c.id]) n++;
    });
    return n;
  }

  /* DeepSeek 导出包：可勾选的对话列表 */
  function renderZipPreview() {
    var box = $("importPreview");
    var btn = $("btnImportConfirm");
    var r = zipResult;

    if (!r || !r.conversations.length) {
      box.hidden = true;
      box.innerHTML = "";
      btn.hidden = true;
      return;
    }

    var totalMsg = 0;
    r.conversations.forEach(function (c) { totalMsg += (c.count || 0); });

    var selCount = zipSelectedCount();
    var allOn = selCount === r.conversations.length;

    box.hidden = false;
    btn.hidden = false;
    btn.disabled = selCount === 0;
    btn.textContent = selCount === 0
      ? "请先勾选要导入的对话"
      : "导入选中的 " + selCount + " 个对话";

    var html = '<div class="zip-toolbar">' +
      "<span>共 " + r.conversations.length + " 个对话 · " + totalMsg + " 条消息</span>" +
      '<button type="button" data-zall="1">' + (allOn ? "全不选" : "全选") + "</button>" +
      "</div>";

    r.conversations.forEach(function (c, i) {
      var on = !!zipSelected[c.id];
      html += '<div class="zip-item' + (on ? " on" : "") + '" data-zid="' + esc(c.id) + '">' +
        '<span class="zip-check">✓</span>' +
        '<span class="zip-title">' + esc(c.title) + "</span>" +
        '<span class="zip-meta">' + (c.count || 0) + " 条 · " + esc(fmtDay(c.updatedAt)) + "</span>" +
        "</div>";
    });

    if (r.skipped) {
      html += '<div class="zip-more">已跳过 ' + r.skipped + " 个（空对话或被内容过滤）</div>";
    }
    if (r.truncated) {
      html += '<div class="zip-more">文件里还有更早的对话未列出</div>';
    }

    box.innerHTML = html;
  }

  function renderImportPreview() {
    if (importMode === "zip") { renderZipPreview(); return; }

    var box = $("importPreview");
    var btn = $("btnImportConfirm");

    if (!previewMsgs.length) {
      box.hidden = true;
      box.innerHTML = "";
      btn.hidden = true;
      return;
    }

    box.hidden = false;
    btn.hidden = false;
    btn.textContent = "确认导入 " + previewMsgs.length + " 条消息";

    var html = "";
    previewMsgs.forEach(function (m, i) {
      html += '<div class="preview-item">' +
        '<button type="button" class="preview-role ' + (m.role === "user" ? "user" : "assistant") +
        '" data-pi="' + i + '">' + (m.role === "user" ? "用户" : "AI") + "</button>" +
        '<div class="preview-text">' + esc(m.content) + "</div>" +
        '<button type="button" class="preview-del" data-pd="' + i + '">×</button>' +
        "</div>";
    });
    box.innerHTML = html;
  }

  function doImportText() {
    var raw = $("importText").value.trim();
    if (!raw) { toast("先把对话内容粘贴进来"); return; }

    importMode = "msgs";
    zipResult = null;
    previewMsgs = parseImported(raw);
    if (!previewMsgs.length) { toast("没解析出对话内容"); return; }

    renderImportPreview();
    toast("解析出 " + previewMsgs.length + " 条，请检查角色是否正确", 2600);

    var box = $("importPreview");
    if (box.scrollIntoView) {
      try { box.scrollIntoView({ behavior: "smooth", block: "nearest" }); } catch (e) { }
    }
  }

  function confirmImport() {
    if (importMode === "zip") { confirmZipImport(); return; }

    if (!previewMsgs.length) { toast("没有可导入的消息"); return; }
    var n = previewMsgs.length;
    importAsSession(previewMsgs, "导入 · ");
    previewMsgs = [];
    renderImportPreview();
    $("importText").value = "";
    closeImport();
    toast("已导入 " + n + " 条消息", 1800);
  }

  /* ---------- DeepSeek 官方导出包（ZIP） ---------- */
  function importFromZip(file) {
    if (!file) return;
    if (!file.size) { toast("这个文件是空的"); return; }
    toast("正在解析压缩包（" + Math.round(file.size / 1024 / 1024 * 10) / 10 + " MB）…", 5000);

    var reader = new FileReader();
    reader.onload = function (e) {
      var buf = e.target.result;
      DSZip.parseExport(buf).then(function (r) {
        if (!r.conversations.length) {
          toast("压缩包里没有可导入的对话", 3200);
          return;
        }
        importMode = "zip";
        zipResult = r;
        previewMsgs = [];
        zipSelected = {};
        renderImportPreview();
        toast("发现 " + r.conversations.length + " 个对话，勾选后导入", 3000);
      }).catch(function (err) {
        toast(err && err.message ? err.message : "解析失败", 5200);
      });
    };
    reader.onerror = function () { toast("文件读取失败"); };
    reader.readAsArrayBuffer(file);
  }

  function confirmZipImport() {
    var r = zipResult;
    if (!r || !r.conversations.length) { toast("没有可导入的对话"); return; }

    var picked = r.conversations.filter(function (c) { return !!zipSelected[c.id]; });
    if (!picked.length) { toast("先勾选要导入的对话"); return; }

    var d = settings.defaultPersona || {};
    var baseName = String(d.name || DEFAULT_NAME).trim() || DEFAULT_NAME;
    var now = Date.now();
    var created = 0;
    var firstNewId = null;

    picked.forEach(function (c) {
      var ts = c.updatedAt || now;
      var s = {
        id: Store.uid("s"),
        title: trimTitle(c.title) || "导入的对话",
        createdAt: ts,
        updatedAt: ts,
        pinned: false,
        persona: { name: baseName, prompt: d.prompt || "", avatar: d.avatar || "" },
        chat: { thinking: false, webSearch: false, model: "" },
        background: "",
        messages: zipTurnsToMessages(c.turns, ts)
      };
      state.sessions.push(s);
      if (!firstNewId) firstNewId = s.id;
      created++;
    });

    state.sessions.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
    // 导入完直接停在刚导入的那个对话上，而不是按时间排序的第一条
    state.activeId = firstNewId || (state.sessions.length ? state.sessions[0].id : null);

    zipResult = null;
    importMode = "msgs";
    renderImportPreview();
    closeImport();
    renderMessages();
    renderTopbar();
    renderDrawer();
    Store.save();
    Store.createSnapshot();
    var noP = !String((settings.defaultPersona || {}).prompt || "").trim();
    toast("已导入 " + created + " 个对话" + (noP ? " · 建议先设置角色设定" : ""), 3000);
  }

  /* 解析 JSON 形式的导出文件（兼容常见字段名） */
  function parseJsonHistory(raw) {
    var obj;
    try { obj = JSON.parse(raw); } catch (e) { return []; }

    var arr = null;
    if (Array.isArray(obj)) arr = obj;
    else if (obj && Array.isArray(obj.messages)) arr = obj.messages;
    else if (obj && Array.isArray(obj.conversation)) arr = obj.conversation;
    else if (obj && Array.isArray(obj.history)) arr = obj.history;
    else if (obj && Array.isArray(obj.data)) arr = obj.data;
    else if (obj && Array.isArray(obj.sessions) && obj.sessions[0] && Array.isArray(obj.sessions[0].messages)) {
      arr = obj.sessions[0].messages;
    }
    if (!Array.isArray(arr)) return [];

    var out = [];
    arr.forEach(function (m) {
      if (!m || typeof m !== "object") return;
      var role = String(m.role || m.sender || m.from || m.type || "").toLowerCase();
      var content = m.content;
      if (content == null) content = m.text;
      if (content == null) content = m.message;

      if (Array.isArray(content)) {
        content = content.map(function (p) {
          if (typeof p === "string") return p;
          return (p && (p.text || p.content)) || "";
        }).join("");
      }
      if (typeof content !== "string") content = "";
      content = content.trim();
      if (!content) return;

      if (role.indexOf("user") !== -1 || role === "human" || role === "我") role = "user";
      else if (role.indexOf("assist") !== -1 || role.indexOf("deepseek") !== -1 ||
        role === "ai" || role === "bot" || role === "model") role = "assistant";
      else return;

      out.push({ role: role, content: content });
    });
    return out;
  }

  function importFromFile(file) {
    var reader = new FileReader();
    reader.onload = function (e) {
      var raw = String(e.target.result || "");
      var msgs = [];

      if (/\.json$/i.test(file.name)) msgs = parseJsonHistory(raw);
      if (!msgs.length) msgs = parseImported(raw);
      if (!msgs.length) { toast("文件里没找到可导入的对话"); return; }

      importMode = "msgs";
      zipResult = null;
      previewMsgs = msgs;
      renderImportPreview();
      $("importText").value = raw.slice(0, 8000);
      toast("已解析 " + msgs.length + " 条，请检查后确认导入", 2600);
    };
    reader.onerror = function () { toast("文件读取失败"); };
    reader.readAsText(file, "utf-8");
  }

  function doImportUrl() {
    var url = $("importUrl").value.trim();
    if (!url) { toast("先填分享链接"); return; }
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;

    toast("正在尝试抓取页面…", 2200);
    fetch(url, { credentials: "omit" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.text();
    }).then(function (html) {
      var text = htmlToText(html);
      var msgs = parseImported(text);
      if (msgs.length < 2) throw new Error("页面里没找到对话内容");
      $("importText").value = text.slice(0, 20000);
      toast("抓取成功，已填入下方，请检查后点「解析并导入」", 3200);
    }).catch(function (e) {
      toast("抓取失败：" + (e.message || "网络限制") + "，请改用方式一", 3600);
    });
  }

  /* ==================================================================
     首次启动公告
     ================================================================== */
  /* 覆盖层自愈：少数设备的合成层不会正确裁剪 transform 移出屏幕的面板，
     会留下一层看不见的全屏遮罩吃掉所有点击。这里检测并强制隐藏。 */
  function auditOverlays() {
    var panels = ["settingsSheet", "personaSheet", "importSheet", "cropper"];
    var healed = 0;

    panels.forEach(function (id) {
      var el = $(id);
      if (!el || el.classList.contains("open")) return;
      var cs;
      try { cs = getComputedStyle(el); } catch (e) { return; }
      if (cs.display === "none" || cs.visibility === "hidden") return;

      var r = el.getBoundingClientRect();
      if (r.width >= window.innerWidth * 0.85 && r.height >= window.innerHeight * 0.85) {
        el.style.visibility = "hidden";
        el.style.pointerEvents = "none";
        healed++;
      }
    });

    if (healed && window.console && console.warn) {
      console.warn("[DeepFish] 覆盖层自愈：隐藏了 " + healed + " 个异常面板");
    }
    return healed;
  }

  /* ==================================================================
     检查更新（GitHub Releases）
     ================================================================== */
  var UPDATE_REPO = "wawawa-ship/DeepFish";
  var UPDATE_API = "https://api.github.com/repos/" + UPDATE_REPO;

  function parseVer(v) {
    return String(v || "").replace(/^v/i, "").trim().split(/[.\-+_]/).map(function (x) {
      return parseInt(x, 10) || 0;
    });
  }

  function cmpVer(a, b) {
    var pa = parseVer(a);
    var pb = parseVer(b);
    var n = Math.max(pa.length, pb.length);
    for (var i = 0; i < n; i++) {
      var x = pa[i] || 0;
      var y = pb[i] || 0;
      if (x > y) return 1;
      if (x < y) return -1;
    }
    return 0;
  }

  /* GitHub API 未登录时每小时只有 60 次，而且按 IP 算——
     校园网 / 运营商 NAT / 公司网络下很容易被别人一起打满，返回 403。
     所以先试官方 API，失败再退到 jsDelivr 读 package.json 的版本号。 */
  var lastCheckAt = 0;

  function fetchTimeout(url, opts, ms) {
    var ctl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, ms);
    var o = opts || {};
    if (ctl) o.signal = ctl.signal;

    return fetch(url, o).then(function (res) {
      clearTimeout(timer);
      return res;
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  function checkViaApi() {
    return fetchTimeout(UPDATE_API + "/releases/latest", {
      method: "GET",
      headers: { "Accept": "application/vnd.github+json" }
    }, 15000).then(function (res) {
      if (res.status === 404) return { kind: "none" };

      if (res.status === 403 || res.status === 429) {
        var reset = parseInt(res.headers.get("X-RateLimit-Reset") || "0", 10);
        var e = new Error("ratelimit");
        e.waitMin = reset ? Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60000)) : 0;
        throw e;
      }
      if (!res.ok) throw new Error("HTTP " + res.status);

      return res.json().then(function (rel) {
        var apk = "";
        (rel.assets || []).forEach(function (a) {
          if (!apk && /\.apk$/i.test(a.name || "")) apk = a.browser_download_url;
        });
        return {
          kind: "release",
          latest: String(rel.tag_name || rel.name || "").replace(/^v/i, ""),
          pageUrl: rel.html_url || ("https://github.com/" + UPDATE_REPO + "/releases"),
          apkUrl: apk,
          notes: String(rel.body || "").replace(/\r/g, "").slice(0, 160)
        };
      });
    });
  }

  /* 备用源：jsDelivr 读仓库里的 package.json，国内一般比 api.github.com 顺 */
  function checkViaCdn() {
    var url = "https://cdn.jsdelivr.net/gh/" + UPDATE_REPO + "@main/package.json";
    return fetchTimeout(url, { method: "GET", cache: "no-store" }, 15000)
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (j) {
        var v = String(j.version || "").replace(/^v/i, "");
        if (!v) throw new Error("没有版本号");
        return {
          kind: "package",
          latest: v,
          pageUrl: "https://github.com/" + UPDATE_REPO + "/releases/latest",
          apkUrl: "",
          notes: ""
        };
      });
  }

  function checkUpdate() {
    var btn = $("btnCheckUpdate");
    if (!btn || btn.disabled) return;

    var now = Date.now();
    if (now - lastCheckAt < 20000) {
      toast("刚查过了，稍微等一下再试", 2000);
      return;
    }
    lastCheckAt = now;

    var original = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = "检查中…";

    var finished = false;
    function done() {
      if (finished) return;
      finished = true;
      btn.disabled = false;
      btn.innerHTML = original;
    }

    checkViaApi().catch(function (err) {
      // 限流或网络失败时，先看备用源能不能给出版本号
      return checkViaCdn().catch(function () { throw err; });
    }).then(function (info) {
      done();
      if (!info) return;

      if (info.kind === "none") {
        toast("作者还没有发布正式版本，发布后再来检查", 3000);
        return;
      }

      var latest = info.latest;
      if (!latest) { toast("没有读到版本号"); return; }

      if (cmpVer(latest, AppVersion) <= 0) {
        toast("已是最新版本 v" + AppVersion, 2400);
        return;
      }

      var fallbackNote = info.kind === "package"
        ? "\n\n（这次没连上 GitHub 接口，只读到了版本号；下载请去 Releases 页面）"
        : "";

      openModal({
        title: "发现新版本 v" + latest,
        message: "当前版本 v" + AppVersion + "\n\n" + (info.notes ? info.notes + "\n\n" : "") +
          "点「去下载」后会把链接复制到剪贴板，在浏览器打开即可。" + fallbackNote,
        okText: "去下载",
        cancelText: "稍后"
      }).then(function (ok) {
        if (!ok) return;
        var url = info.apkUrl || info.pageUrl;
        if (isNative()) {
          copyText(url).then(function () {
            toast("下载链接已复制，去浏览器打开", 3200);
          }).catch(function () {
            toast(url, 4000);
          });
        } else {
          try { window.open(url, "_blank"); } catch (e) { }
        }
      });
    }).catch(function (err) {
      done();
      var msg;
      if (err && err.name === "AbortError") {
        msg = "请求超时，换个网络再试试";
      } else if (err && err.message === "ratelimit") {
        msg = "GitHub 接口被限流了（每小时有次数上限）" +
          (err.waitMin ? "，约 " + err.waitMin + " 分钟后恢复" : "");
      } else {
        msg = (err && err.message) || "网络不通";
      }
      toast("检查更新失败：" + msg, 3800);
    });
  }

  /* ==================================================================
     长期记忆：把超出上下文窗口的旧对话压缩成摘要
     否则聊过 30 条之后，前面发生的事就彻底丢了，角色只能靠一句设定硬撑。
     ================================================================== */
  var summarizing = {};

  function maybeUpdateMemory(session) {
    if (!settings.autoMemory) return;
    if (!settings.apiKey) return;
    if (!session || summarizing[session.id]) return;

    // 展开成 user / assistant 序列（只取当前选中的版本）
    var msgs = [];
    (session.messages || []).forEach(function (turn) {
      var edit = turn.edits && (turn.edits[turn.activeEdit] || turn.edits[0]);
      if (!edit) return;
      if (edit.text) msgs.push({ role: "user", content: edit.text });
      var rep = edit.replies[edit.activeReply] || edit.replies[0];
      if (rep && rep.content && !rep.error) {
        msgs.push({ role: "assistant", content: rep.content });
      }
    });

    var covered = session.memoryCovered || 0;

    // 按实际字数判断是否接近预算——没超之前一律发原文，效果最好
    var budgetChars = parseInt(settings.contextBudget, 10) || 120000;
    var totalChars = 0;
    for (var i = covered; i < msgs.length; i++) {
      totalChars += String(msgs[i].content || "").length;
    }
    if (totalChars <= budgetChars * 0.85) return;

    // 超了就砍掉最前面一段，留出 60% 预算的空间，避免频繁触发
    var target = budgetChars * 0.6;
    var sum = 0;
    var cut = msgs.length;
    for (var j = msgs.length - 1; j >= covered; j--) {
      var len = String(msgs[j].content || "").length;
      if (sum + len > target) break;
      sum += len;
      cut = j;
    }
    if (cut <= covered || cut - covered < 6) return;

    var chunk = msgs.slice(covered, cut);
    summarizing[session.id] = true;

    var body = chunk.map(function (m) {
      var who = m.role === "user" ? "用户" : "角色";
      return who + "：" + String(m.content).slice(0, 600);
    }).join("\n");

    var prompt = [
      {
        role: "system",
        content: "你在帮一段角色扮演对话整理长期记忆。只输出记忆内容本身，不要解释、不要寒暄、不要加标题。"
      },
      {
        role: "user",
        content:
          "【已有记忆】\n" + (session.memory || "（暂无）") +
          "\n\n【新发生的对话】\n" + body +
          "\n\n请合并成一份新的记忆，300 字以内。必须保留：\n" +
          "1. 用户的称呼、性格、喜好\n" +
          "2. 已经发生的关键事件、约定\n" +
          "3. 角色对用户的态度与关系变化\n" +
          "旧记忆里过时的内容直接改写，不要简单追加。"
      }
    ];

    API.complete(settings, prompt, 700).then(function (text) {
      var clean = String(text || "").trim();
      if (!clean) return;
      session.memory = clean.slice(0, 1500);
      session.memoryCovered = cut;
      Store.save();

      // 如果正在看这个对话的角色面板，同步显示
      var cur = getSession();
      if (cur && cur.id === session.id && $("personaSheet").classList.contains("open")) {
        $("personaMemory").value = session.memory;
      }
    }).catch(function () {
      // 记忆整理失败不影响聊天
    }).then(function () {
      summarizing[session.id] = false;
    });
  }

  function checkNotice() {
    $("notice").hidden = !!settings.agreedNotice;
  }

  function agreeNotice() {
    settings.agreedNotice = true;
    Store.saveImmediate();
    $("notice").hidden = true;
  }

  /* ==================================================================
     原生外壳（安卓返回键）
     ================================================================== */
  var backPressedAt = 0;

  function setupNativeBack() {
    if (!isNative()) return;
    try {
      var AppPlugin = window.Capacitor.Plugins.App;
      if (!AppPlugin || !AppPlugin.addListener) return;
      AppPlugin.addListener("backButton", function () {
        // 公告未同意前不响应返回键
        if ($("notice") && $("notice").hidden === false) return;
        if ($("modal").hidden === false) {
          var cancel = $("modalCancel");
          if (cancel) cancel.onclick();
          return;
        }
        if ($("cropper").classList.contains("open")) {
          closeCropper();
          return;
        }
        if ($("importSheet").classList.contains("open")) {
          closeImport();
          return;
        }
        if ($("personaSheet").classList.contains("open")) {
          closePersona();
          return;
        }
        if ($("settingsSheet").classList.contains("open")) {
          closeSettings();
          return;
        }
        // 从搜索/收藏跳过来的，先原路返回
        if (typeof returnTo !== "undefined" && returnTo) {
          var backTo = returnTo;
          returnTo = null;
          updateMenuButton();
          if (backTo === "search") openSearch(true);
          else if (backTo === "favs") openFavs(true);
          return;
        }
        if ($("searchPage").classList.contains("open")) {
          closeSearch();
          return;
        }
        if ($("favPage").classList.contains("open")) {
          closeFavs();
          return;
        }

        // 唱片箱：先关内层，再关页面
        if ($("discPage").classList.contains("open")) {
          if ($("discAddSheet").classList.contains("open")) { closeSheet("discAddSheet"); return; }
          if ($("lyricSheet").classList.contains("open")) { closeSheet("lyricSheet"); return; }
          if ($("discPage").classList.contains("show-lyric")) { closeLyric(); return; }
          if ($("discComments") && !$("discComments").hidden) { $("discComments").hidden = true; return; }
          if ($("discList") && !$("discList").hidden) { $("discList").hidden = true; return; }
          closeDiscBox();
          return;
        }

        if ($("drawer").classList.contains("open")) {
          closeDrawer();
          return;
        }
        if (streaming) {
          stopGeneration();
          return;
        }

        // 再按一次才真的退出
        var now = Date.now();
        if (now - backPressedAt < 2000) {
          try { AppPlugin.exitApp(); } catch (e) { }
          return;
        }
        backPressedAt = now;
        toast("再按一次返回键退出 DeepFish", 2000);
      });
    } catch (e) { /* 插件不存在时忽略 */ }
  }

  /* ==================================================================
     启动
     ================================================================== */
  function boot() {
    updateViewport();

    function fatal(msg) {
      if (typeof window.__fatal === "function") window.__fatal(msg);
      else {
        try { document.title = "ERR " + msg; } catch (e) { }
      }
    }

    // 初始化最多等 2.2 秒；本地存储异常时用临时状态先把界面点亮
    var timer = setTimeout(function () { timer = null; }, 0);
    var timeoutPromise = new Promise(function (resolve) {
      timer = setTimeout(function () { resolve(null); }, 2200);
    });

    Promise.race([Store.init(), timeoutPromise]).then(function (st) {
      if (timer) { clearTimeout(timer); timer = null; }

      if (!st) {
        // 超时兜底：界面可用，但可能无法持久化
        st = Store.state || Store.defaultState();
        if (!Store.state) Store.state = st;
        fatal("提示：本地存储响应超时，已用临时模式启动（本次对话可能无法保存）");
      }

      state = st;
      settings = st.settings || Store.defaultSettings();
      applyTheme();

      // 修正非法 activeId
      if (state.activeId) {
        var exists = false;
        for (var i = 0; i < state.sessions.length; i++) {
          if (state.sessions[i].id === state.activeId) exists = true;
        }
        if (!exists) state.activeId = state.sessions.length ? state.sessions[0].id : null;
      }

      renderMessages();
      renderTopbar();
      renderDrawer();
      syncSettingsUI();
      updateSendState();
      // 打开就先停在最新一条，不然要往下滑很久
      snapToBottom();
      bindEvents();
      setupNativeBack();
      loadLyricBrightness();
      checkNotice();
      renderAttachments();

      // 清掉没有对应回复的语音缓存（例如以前崩溃留下的）
      setTimeout(function () {
        try {
          if (Store.pruneTts) Store.pruneTts(allReplyIds());
        } catch (e) { }
      }, 1500);

      // 启动后自检一次，防止某些设备上出现「透明遮罩」挡住点击
      setTimeout(function () {
        try { auditOverlays(); } catch (e) { }
      }, 400);
      setTimeout(function () {
        try { auditOverlays(); } catch (e) { }
      }, 1600);

      if (window.__bootTimer) { clearTimeout(window.__bootTimer); window.__bootTimer = null; }
      window.__ready = true;

      try { history.pushState(null, ""); } catch (e) { }

      // 启动快照（每日一份足够）
      try { Store.createSnapshot(); } catch (e) { }

      // PWA：只在浏览器环境注册 Service Worker；
      // 原生外壳里必须注销，否则升级 APK 后可能一直读到旧缓存
      if ("serviceWorker" in navigator) {
        if (isNative()) {
          navigator.serviceWorker.getRegistrations().then(function (list) {
            for (var i = 0; i < list.length; i++) list[i].unregister();
          }).catch(function () { });
        } else if (location.protocol === "http:" || location.protocol === "https:") {
          navigator.serviceWorker.register("sw.js").catch(function () { });
        }
      }
    }).catch(function (err) {
      fatal("启动失败：" + (err && err.message ? err.message : err));
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
