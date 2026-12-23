// ===== Φ (Phi) 桌宠：四状态状态机 + 待机微行为 + 视线跟随 =====
// 待机 idle / 工作 working / 庆祝 celebrate / 报错 error
// 命名规范：CSS 类 .phi-*、data 属性 data-phi-*、API window.PhiPet
(function () {
  "use strict";

  var MODES = ["idle", "working", "celebrate", "error"];

  var MODE_TEXT = {
    idle:      { status: "待机中",   detail: "会眨眼，也会看你", toggle: "开始工作" },
    working:   { status: "工作中",   detail: "快速敲代码",       toggle: "完成工作" },
    celebrate: { status: "庆祝中",   detail: "工作成功",         toggle: "报错演示" },
    error:     { status: "报错中",   detail: "故障抖动",         toggle: "返回待机" }
  };

  var REDUCED_MOTION = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  // 视线位移上限（em，随桌宠字号缩放：100px 字号 ≈ 2.6px 横 / 1.8px 纵）
  var GAZE_X = 0.026;
  var GAZE_Y = 0.018;

  // 待机微行为：cls 挂在 .phi-pet 上，ms 与 CSS 动画时长对齐（略长，含收势）
  var BEHAVIORS = [
    { cls: "is-tilting", ms: 1060, weight: 3 },
    { cls: "is-hopping", ms: 760, weight: 3 },
    { cls: "is-waving", ms: 1140, weight: 2 },
    { cls: "is-double-blink", ms: 420, weight: 3 }
  ];

  var CONFETTI_COLORS = [
    "#fde047", "#93c5fd", "#c4b5fd", "#86efac", "#fda4af", "#fbbf24", "#67e8f9"
  ];

  function getMode(root) {
    return root.dataset.phiMode === "working" ? "working"
         : root.dataset.phiMode === "celebrate" ? "celebrate"
         : root.dataset.phiMode === "error" ? "error"
         : "idle";
  }

  function updateModeText(root, mode) {
    var card = root.closest(".phi-card");
    if (!card) return;

    var info = MODE_TEXT[mode] || MODE_TEXT.idle;
    var status = card.querySelector("[data-phi-status]");
    var detail = card.querySelector("[data-phi-detail]");
    var toggle = card.querySelector("[data-phi-mode-toggle]");

    if (status) status.textContent = info.status;
    if (detail) detail.textContent = info.detail;
    if (toggle) toggle.textContent = info.toggle;
  }

  function randomizeConfetti(root) {
    var items = root.querySelectorAll(".phi-confetti");
    var bucket = 88 / items.length;
    for (var i = 0; i < items.length; i++) {
      var el = items[i];
      var style = el.style;
      style.setProperty("--phi-confetti-x", (4 + bucket * i + Math.random() * bucket * 0.8).toFixed(1) + "%");
      style.setProperty("--phi-confetti-y", (8 + Math.random() * 48).toFixed(1) + "%");
      style.setProperty("--phi-confetti-delay", (-Math.random() * 1.5).toFixed(2) + "s");
      style.setProperty("--phi-confetti-size", (0.10 + Math.random() * 0.12).toFixed(2) + "em");
      style.setProperty("--phi-confetti-spin", (Math.random() < 0.5 ? -1 : 1) * (20 + Math.random() * 40).toFixed(0) + "deg");
      style.setProperty("--phi-confetti-scale", (1 + Math.random() * 0.5).toFixed(2));
      style.setProperty("--phi-confetti-color", CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)]);
    }
  }

  function setPhiPetMode(root, mode) {
    var nextMode = MODES.indexOf(mode) !== -1 ? mode : "idle";
    var prevMode = getMode(root);
    var changed = prevMode !== nextMode;

    // 过渡脉冲必须挂在 .phi-pet 本体上：CSS 选择器是 .phi-pet.is-phi-mode-transitioning
    // （挂在 .phi-pet-root 上永远匹配不到，这段动画此前是死的）。
    // 只在模式真的变化时播放：harness 每个 running 状态事件都会调一次 working，
    // 无条件重放会把 420ms 脉冲叠成持续抽搐。连切两次则先摘类再强制回流重放，
    // 并清掉上一个收尾定时器，否则旧定时器会提前掐掉新脉冲。
    if (changed && root.classList.contains("phi-pet")) {
      root.classList.remove("is-phi-mode-transitioning");
      void root.offsetWidth;
      root.classList.add("is-phi-mode-transitioning");
      window.clearTimeout(root.__phiTransitionTimer);
      root.__phiTransitionTimer = window.setTimeout(function () {
        root.classList.remove("is-phi-mode-transitioning");
        root.__phiTransitionTimer = 0;
      }, 300);
    }
    root.classList.toggle("is-working", nextMode === "working");
    root.classList.toggle("is-celebrating", nextMode === "celebrate");
    root.classList.toggle("is-erroring", nextMode === "error");
    if (root.parentNode && root.parentNode.classList) {
      root.parentNode.classList.toggle("state-celebrate", nextMode === "celebrate");
    }
    root.dataset.phiMode = nextMode;
    if (nextMode === "celebrate") randomizeConfetti(root);
    updateModeText(root, nextMode);
    if (changed && typeof root.__phiModeChanged === "function") root.__phiModeChanged(nextMode);
  }

  function initPhiPet(root) {
    if (!root || root.__phiInited) return function () {};
    root.__phiInited = true;

    var eyes = root.querySelector(".phi-eyes");
    if (!eyes) return function () {};

    var destroyed = false;
    var toggle = root.closest(".phi-card")?.querySelector("[data-phi-mode-toggle]");
    var hostRoot = root.parentNode && root.parentNode.classList ? root.parentNode : null;
    var blinkTimer = 0, blinkEndTimer = 0;
    var saccadeTimer = 0, behaviorTimer = 0, behaviorEndTimer = 0;
    var perkTimer = 0, pokeTimer = 0, landingTimer = 0, dizzyTimer = 0, drowsyTimer = 0;
    var shadowTimer = 0;
    var clickTimes = [];
    var drowsy = false;

    // 拖拽滞后与倾角参数（适中档 ~42ms 时间常数，与 harness.js 拖拽追随同步）
    var DRAG_POS_RATE = 23;
    var DRAG_TILT_GAIN = 0.65;
    var DRAG_TILT_RATE = 16;

    // ---------- 结构补丁：眼睛外层（只负责视线位移）＋像素弯眼＋落地投影 ----------
    var eyesWrap = root.querySelector(".phi-eyes-wrap");
    if (!eyesWrap && eyes.parentNode) {
      eyesWrap = document.createElement("div");
      eyesWrap.className = "phi-eyes-wrap";
      eyesWrap.setAttribute("aria-hidden", "true");
      eyes.parentNode.insertBefore(eyesWrap, eyes);
      eyesWrap.appendChild(eyes);
    }

    if (eyesWrap && !root.querySelector(".phi-happy-eyes")) {
      var tmp = document.createElement("div");
      tmp.innerHTML = '<svg class="phi-part phi-happy-eyes" viewBox="0 0 25 14" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="2" y="4" width="3" height="1" fill="var(--phi-outline)"/><rect x="1" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="5" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="5" width="3" height="1" fill="var(--phi-eye)"/><rect x="0" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="3" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="1" y="6" width="2" height="1" fill="var(--phi-eye)"/><rect x="4" y="6" width="2" height="1" fill="var(--phi-eye)"/><rect x="0" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="4" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="1" y="7" width="1" height="1" fill="var(--phi-eye-dark)"/><rect x="5" y="7" width="1" height="1" fill="var(--phi-eye-dark)"/><rect x="1" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="5" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="4" width="3" height="1" fill="var(--phi-outline)"/><rect x="19" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="23" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="5" width="3" height="1" fill="var(--phi-eye)"/><rect x="18" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="21" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="19" y="6" width="2" height="1" fill="var(--phi-eye)"/><rect x="22" y="6" width="2" height="1" fill="var(--phi-eye)"/><rect x="18" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="22" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="19" y="7" width="1" height="1" fill="var(--phi-eye-dark)"/><rect x="23" y="7" width="1" height="1" fill="var(--phi-eye-dark)"/><rect x="19" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="23" y="8" width="1" height="1" fill="var(--phi-outline)"/></svg>';
      if (tmp.firstChild) eyesWrap.appendChild(tmp.firstChild);
    }

    if (root.parentNode && !root.parentNode.querySelector(".phi-shadow")) {
      var shadowEl = document.createElement("div");
      shadowEl.className = "phi-shadow";
      shadowEl.setAttribute("aria-hidden", "true");
      root.parentNode.insertBefore(shadowEl, root);
    }

    function pulseHostState(cls, ms) {
      if (!hostRoot) return;
      hostRoot.classList.remove("state-hopping", "state-landing", "state-dizzy");
      void hostRoot.offsetWidth;
      hostRoot.classList.add(cls);
      window.clearTimeout(shadowTimer);
      shadowTimer = window.setTimeout(function () {
        if (hostRoot) hostRoot.classList.remove(cls);
      }, ms);
    }

    function wakeUp(withPerk) {
      if (drowsy) {
        drowsy = false;
        root.classList.remove("is-drowsy");
        if (withPerk && getMode(root) === "idle" && !REDUCED_MOTION) {
          window.clearTimeout(perkTimer);
          pulse("is-perking");
          perkTimer = window.setTimeout(function () { root.classList.remove("is-perking"); }, 520);
        }
      }
      scheduleDrowsy();
    }

    function scheduleDrowsy() {
      window.clearTimeout(drowsyTimer);
      if (destroyed || REDUCED_MOTION) return;
      drowsyTimer = window.setTimeout(function () {
        if (!destroyed && !document.hidden && getMode(root) === "idle" && !drag.active && !gaze.hovering) {
          drowsy = true;
          clearBehavior();
          root.classList.add("is-drowsy");
          gaze.tx = 0; gaze.ty = 0; gaze.tLean = 0;
          kickMotion();
        } else {
          scheduleDrowsy();
        }
      }, 35000);
    }

    // ---------- 统一帧率无关阻尼循环：视线 + 身体微偏 + 拖拽滞后倾角 ----------
    var gaze = { x: 0, y: 0, tx: 0, ty: 0, lean: 0, tLean: 0, rect: null, rectAt: 0, hovering: false };
    var drag = { active: false, moved: false, startX: 0, startY: 0, x: 0, y: 0, tx: 0, ty: 0, tilt: 0 };
    var motionRaf = 0, lastFrameTs = 0;

    function eyesCenter() {
      var now = Date.now();
      if (!gaze.rect || now - gaze.rectAt > 240) {
        var target = eyesWrap || eyes;
        var rect = target.getBoundingClientRect();
        gaze.rect = { cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
        gaze.rectAt = now;
      }
      return gaze.rect;
    }

    function applyMotionStyles() {
      root.style.setProperty("--phi-gaze-x", gaze.x.toFixed(4) + "em");
      root.style.setProperty("--phi-gaze-y", gaze.y.toFixed(4) + "em");
      root.style.setProperty("--phi-body-lean", gaze.lean.toFixed(2) + "deg");
      if (drag.active || Math.abs(drag.tilt) > 0.05) {
        root.style.setProperty("--phi-drag-tilt", drag.tilt.toFixed(2) + "deg");
      } else {
        root.style.removeProperty("--phi-drag-tilt");
      }
    }

    function stepMotion(now) {
      motionRaf = 0;
      if (destroyed) return;
      var ts = typeof now === "number" ? now : performance.now();
      var dt = lastFrameTs ? Math.min(0.05, Math.max(0.001, (ts - lastFrameTs) / 1000)) : 0.016;
      lastFrameTs = ts;

      // 视线与头部微偏（帧率无关指数平滑）
      var kGaze = 1 - Math.exp(-14 * dt);
      var kLean = 1 - Math.exp(-8 * dt);
      gaze.x += (gaze.tx - gaze.x) * kGaze;
      gaze.y += (gaze.ty - gaze.y) * kGaze;
      gaze.lean += (gaze.tLean - gaze.lean) * kLean;

      var gazeSettled = Math.abs(gaze.tx - gaze.x) < 0.0004
                     && Math.abs(gaze.ty - gaze.y) < 0.0004
                     && Math.abs(gaze.tLean - gaze.lean) < 0.03;
      if (gazeSettled) {
        gaze.x = gaze.tx;
        gaze.y = gaze.ty;
        gaze.lean = gaze.tLean;
      }

      // 拖拽滞后估算（与 harness.js 同参 k = 23/s）直接驱动倾角，停手自动回正
      var lagX = drag.tx - drag.x;
      var lagY = drag.ty - drag.y;
      var kPos = 1 - Math.exp(-DRAG_POS_RATE * dt);
      drag.x += lagX * kPos;
      drag.y += lagY * kPos;
      if (Math.abs(drag.tx - drag.x) < 0.05) drag.x = drag.tx;
      if (Math.abs(drag.ty - drag.y) < 0.05) drag.y = drag.ty;

      var targetTilt = (drag.active && drag.moved)
        ? Math.max(-13, Math.min(13, lagX * DRAG_TILT_GAIN))
        : 0;
      drag.tilt += (targetTilt - drag.tilt) * (1 - Math.exp(-DRAG_TILT_RATE * dt));
      if (Math.abs(drag.tilt - targetTilt) < 0.04) drag.tilt = targetTilt;

      var dragSettled = !drag.active
                     && drag.x === drag.tx
                     && drag.y === drag.ty
                     && drag.tilt === 0;

      applyMotionStyles();
      if (!gazeSettled || !dragSettled) {
        kickMotion();
      } else {
        lastFrameTs = 0;
      }
    }

    function kickMotion() {
      if (destroyed || motionRaf) return;
      motionRaf = window.requestAnimationFrame
        ? window.requestAnimationFrame(stepMotion)
        : window.setTimeout(function () { stepMotion(performance.now()); }, 16);
    }

    function aimAt(clientX, clientY) {
      var c = eyesCenter();
      var dx = clientX - c.cx;
      var dy = clientY - c.cy;
      var dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < 6) {
        gaze.tx = 0;
        gaze.ty = 0;
        gaze.tLean = 0;
        kickMotion();
        return;
      }
      // 近了看满、远了收一点：仍是那个方向，但不会“死死盯着”
      var strength = 0.4 + 0.6 * Math.max(0, 1 - dist / 560);
      gaze.tx = (dx / dist) * GAZE_X * strength;
      gaze.ty = (dy / dist) * GAZE_Y * strength;
      gaze.tLean = (dx / dist) * 2.2 * strength;
      kickMotion();
    }

    function scheduleSaccade() {
      if (destroyed) return;
      saccadeTimer = window.setTimeout(function () {
        if (!document.hidden && getMode(root) === "idle" && !gaze.hovering && !drowsy) {
          var angle = Math.random() * Math.PI * 2;
          var radius = 0.3 + Math.random() * 0.7;
          gaze.tx = Math.cos(angle) * GAZE_X * radius;
          gaze.ty = Math.sin(angle) * GAZE_Y * radius;
          gaze.tLean = Math.cos(angle) * 1.1 * radius;
          kickMotion();
        }
        scheduleSaccade();
      }, 1500 + Math.random() * 3400);
    }

    // ---------- 待机微行为：左右歪头 / 蹦一下 / 左右招手 / 连眨两下 ----------
    function pickBehavior() {
      var total = 0, i;
      for (i = 0; i < BEHAVIORS.length; i++) total += BEHAVIORS[i].weight;
      var roll = Math.random() * total;
      for (i = 0; i < BEHAVIORS.length; i++) {
        roll -= BEHAVIORS[i].weight;
        if (roll <= 0) return BEHAVIORS[i];
      }
      return BEHAVIORS[0];
    }

    function clearBehavior() {
      for (var i = 0; i < BEHAVIORS.length; i++) root.classList.remove(BEHAVIORS[i].cls);
      root.classList.remove("is-waving-left");
    }

    function scheduleBehavior(delay) {
      if (destroyed || REDUCED_MOTION) return;
      behaviorTimer = window.setTimeout(function () {
        if (document.hidden || getMode(root) !== "idle" || root.classList.contains("is-dragging") || drowsy || root.classList.contains("is-dizzy")) {
          scheduleBehavior(2200);
          return;
        }
        clearBehavior();
        var behavior = pickBehavior();
        var activeCls = behavior.cls;
        if (activeCls === "is-tilting") {
          var dir = Math.random() < 0.5 ? -1 : 1;
          root.style.setProperty("--phi-tilt-dir", String(dir));
          gaze.tx = dir * GAZE_X * 0.85;
          gaze.ty = -GAZE_Y * 0.25;
          kickMotion();
        } else if (activeCls === "is-waving" && Math.random() < 0.5) {
          activeCls = "is-waving-left";
        } else if (activeCls === "is-hopping") {
          pulseHostState("state-hopping", 720);
        }
        root.classList.add(activeCls);
        behaviorEndTimer = window.setTimeout(function () {
          root.classList.remove(activeCls);
          scheduleBehavior(4200 + Math.random() * 7600);
        }, behavior.ms);
      }, typeof delay === "number" ? delay : 5200 + Math.random() * 7000);
    }

    // ---------- 交互反应 ----------
    var suppressPoke = false;

    function pulse(cls) {
      root.classList.remove(cls);
      void root.offsetWidth; // 同一类连续触发时也能重放动画
      root.classList.add(cls);
    }

    function onPointerMove(event) {
      if (event.pointerType === "touch") return;
      if (getMode(root) !== "idle") return;
      if (drowsy) return;
      aimAt(event.clientX, event.clientY);
    }

    function onPointerEnter(event) {
      gaze.hovering = true;
      var wasDrowsy = drowsy;
      wakeUp(false);
      if (typeof event.clientX === "number") aimAt(event.clientX, event.clientY);
      if (getMode(root) === "idle" && !REDUCED_MOTION && !root.classList.contains("is-dizzy")) {
        window.clearTimeout(perkTimer);
        pulse("is-perking");
        perkTimer = window.setTimeout(function () { root.classList.remove("is-perking"); }, wasDrowsy ? 560 : 520);
      }
    }

    function onPointerLeave() {
      gaze.hovering = false;
    }

    function onClick() {
      if (suppressPoke) return;
      wakeUp(false);
      if (getMode(root) !== "idle" || REDUCED_MOTION) return;

      var now = Date.now();
      clickTimes = clickTimes.filter(function (t) { return now - t < 1100; });
      clickTimes.push(now);

      if (clickTimes.length >= 3) {
        clickTimes = [];
        window.clearTimeout(pokeTimer);
        window.clearTimeout(dizzyTimer);
        root.classList.remove("is-poked");
        pulse("is-dizzy");
        pulseHostState("state-dizzy", 1280);
        dizzyTimer = window.setTimeout(function () {
          root.classList.remove("is-dizzy");
        }, 1280);
        return;
      }

      if (root.classList.contains("is-dizzy")) return;
      window.clearTimeout(pokeTimer);
      pulse("is-poked");
      pokeTimer = window.setTimeout(function () { root.classList.remove("is-poked"); }, 620);
    }

    // 拖拽由 harness.js 负责实际 left/top 平滑位移，这里同步估算滞后量做姿态反应
    function onPointerDown(event) {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      wakeUp(false);
      drag.active = true;
      drag.moved = false;
      drag.startX = event.clientX;
      drag.startY = event.clientY;
      drag.x = event.clientX;
      drag.y = event.clientY;
      drag.tx = event.clientX;
      drag.ty = event.clientY;
    }

    function onDragMove(event) {
      if (!drag.active) return;
      var dx = event.clientX - drag.startX;
      var dy = event.clientY - drag.startY;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
        drag.moved = true;
        root.classList.add("is-dragging");
        if (hostRoot) hostRoot.classList.add("state-dragging");
      }
      if (!drag.moved) return;
      drag.tx = event.clientX;
      drag.ty = event.clientY;
      kickMotion();
    }

    function onPointerUp() {
      if (!drag.active) return;
      drag.active = false;
      if (hostRoot) hostRoot.classList.remove("state-dragging");
      if (!drag.moved) return;
      drag.moved = false;
      suppressPoke = true;
      window.setTimeout(function () { suppressPoke = false; }, 0);
      root.classList.remove("is-dragging");
      kickMotion();
      if (!REDUCED_MOTION) {
        window.clearTimeout(landingTimer);
        pulse("is-landing");
        pulseHostState("state-landing", 520);
        landingTimer = window.setTimeout(function () { root.classList.remove("is-landing"); }, 520);
      }
    }

    function onWindowBlur() {
      gaze.tx = 0;
      gaze.ty = 0;
      gaze.tLean = 0;
      kickMotion();
    }

    // 模式切换时清掉待机类，避免「工作时还在招手」
    root.__phiModeChanged = function (mode) {
      clearBehavior();
      drowsy = false;
      clickTimes = [];
      window.clearTimeout(perkTimer);
      window.clearTimeout(pokeTimer);
      window.clearTimeout(landingTimer);
      window.clearTimeout(dizzyTimer);
      window.clearTimeout(shadowTimer);
      root.classList.remove("is-perking", "is-poked", "is-landing", "is-dragging", "is-dizzy", "is-drowsy");
      if (hostRoot) hostRoot.classList.remove("state-hopping", "state-landing", "state-dragging", "state-dizzy");
      if (mode !== "idle") {
        gaze.tx = 0;
        gaze.ty = 0;
        gaze.tLean = 0;
        kickMotion();
      } else {
        scheduleDrowsy();
      }
    };

    // ---------- 眨眼（原有逻辑，保留节奏） ----------
    function scheduleBlink() {
      if (destroyed) return;
      var mode = getMode(root);
      var delay;
      if (mode === "working") {
        delay = 3800 + Math.random() * 3000;
      } else if (mode === "celebrate" || mode === "error") {
        delay = 5000 + Math.random() * 3000;
      } else {
        delay = 2600 + Math.random() * 4300;
      }

      blinkTimer = window.setTimeout(function () {
        if (document.visibilityState !== "hidden" && getMode(root) !== "celebrate" && getMode(root) !== "error" && !drowsy && !root.classList.contains("is-dizzy")) {
          eyes.classList.remove("is-blinking");
          void eyes.offsetWidth;
          eyes.classList.add("is-blinking");
          blinkEndTimer = window.setTimeout(function () {
            eyes.classList.remove("is-blinking");
          }, 190);
        }
        scheduleBlink();
      }, delay);
    }

    function handleToggle() {
      var order = { idle: "working", working: "celebrate", celebrate: "error", error: "idle" };
      setPhiPetMode(root, order[getMode(root)]);
    }

    if (toggle) toggle.addEventListener("click", handleToggle);
    updateModeText(root, getMode(root));
    if (getMode(root) === "working") root.classList.add("is-working");
    if (getMode(root) === "celebrate") {
      root.classList.add("is-celebrating");
      if (hostRoot) hostRoot.classList.add("state-celebrate");
    }
    if (getMode(root) === "error") root.classList.add("is-erroring");
    randomizeConfetti(root);
    scheduleBlink();

    if (!REDUCED_MOTION) {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
      window.addEventListener("pointermove", onDragMove, { passive: true });
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerUp);
      window.addEventListener("blur", onWindowBlur);
      root.addEventListener("pointerenter", onPointerEnter);
      root.addEventListener("pointerleave", onPointerLeave);
      root.addEventListener("pointerdown", onPointerDown);
      root.addEventListener("click", onClick);
      scheduleSaccade();
      scheduleBehavior(2600 + Math.random() * 4200);
      scheduleDrowsy();
      applyMotionStyles();
    }

    return function destroy() {
      destroyed = true;
      var timers = [
        blinkTimer, blinkEndTimer, saccadeTimer, behaviorTimer, behaviorEndTimer,
        perkTimer, pokeTimer, landingTimer, dizzyTimer, drowsyTimer, shadowTimer,
        root.__phiTransitionTimer
      ];
      for (var i = 0; i < timers.length; i++) window.clearTimeout(timers[i]);
      root.__phiTransitionTimer = 0;
      if (motionRaf && window.cancelAnimationFrame) window.cancelAnimationFrame(motionRaf);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointermove", onDragMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.removeEventListener("blur", onWindowBlur);
      root.removeEventListener("pointerenter", onPointerEnter);
      root.removeEventListener("pointerleave", onPointerLeave);
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("click", onClick);
      clearBehavior();
      root.classList.remove("is-poked", "is-perking", "is-landing", "is-dragging", "is-blinking", "is-dizzy", "is-drowsy");
      if (hostRoot) hostRoot.classList.remove("state-hopping", "state-landing", "state-dragging", "state-dizzy", "state-celebrate");
      root.style.removeProperty("--phi-gaze-x");
      root.style.removeProperty("--phi-gaze-y");
      root.style.removeProperty("--phi-body-lean");
      root.style.removeProperty("--phi-tilt-dir");
      root.style.removeProperty("--phi-drag-tilt");
      root.__phiModeChanged = null;
      if (toggle) toggle.removeEventListener("click", handleToggle);
    };
  }

  // 主页面桌宠与可视化常驻 Φ 共用这一份形象（2026-12-13，第 2.5 期）：巨型像素
  // SVG 只维护在这里；harness.js 运行时取 PhiPet.html()，别在别处复制第二份。
  function buildPhiPetHtml() {
    return ''
    + '<div class="phi-pet" data-phi-pet data-phi-mode="idle">'
    + '<div class="phi-code-symbols" aria-hidden="true">'
    + '<span class="phi-code-symbol phi-code-symbol-1">{}</span>'
    + '<span class="phi-code-symbol phi-code-symbol-2">&lt;&gt;</span>'
    + '<span class="phi-code-symbol phi-code-symbol-3">01</span>'
    + '<span class="phi-code-symbol phi-code-symbol-4">/</span>'
    + '<span class="phi-code-symbol phi-code-symbol-5">&lt;/&gt;</span>'
    + '</div>'
    + '<div class="phi-celebrate" aria-hidden="true">'
    + '<span class="phi-confetti">★</span>'
    + '<span class="phi-confetti">♥</span>'
    + '<span class="phi-confetti">✦</span>'
    + '<span class="phi-confetti">♥</span>'
    + '<span class="phi-confetti">★</span>'
    + '<span class="phi-confetti">✿</span>'
    + '<span class="phi-confetti">❖</span>'
    + '</div>'
    + '<div class="phi-bubbles" aria-hidden="true">'
    + '<span class="phi-bubble phi-bubble-1">●</span>'
    + '<span class="phi-bubble phi-bubble-2">▪</span>'
    + '<span class="phi-bubble phi-bubble-3">●</span>'
    + '<span class="phi-bubble phi-bubble-4">█</span>'
    + '<span class="phi-bubble phi-bubble-5">▪</span>'
    + '<span class="phi-bubble phi-bubble-6">●</span>'
    + '</div>'
    + '<div class="phi-character">'
    + '<svg class="phi-part phi-body" viewBox="0 0 48 56" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="20" y="0" width="8" height="1" fill="var(--phi-outline)"/><rect x="14" y="1" width="7" height="1" fill="var(--phi-outline)"/><rect x="27" y="1" width="7" height="1" fill="var(--phi-outline)"/><rect x="13" y="2" width="2" height="1" fill="var(--phi-outline)"/><rect x="33" y="2" width="2" height="1" fill="var(--phi-outline)"/><rect x="11" y="3" width="3" height="1" fill="var(--phi-outline)"/><rect x="34" y="3" width="3" height="1" fill="var(--phi-outline)"/><rect x="10" y="4" width="2" height="1" fill="var(--phi-outline)"/><rect x="13" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="34" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="36" y="4" width="2" height="1" fill="var(--phi-outline)"/><rect x="8" y="5" width="3" height="1" fill="var(--phi-outline)"/><rect x="37" y="5" width="3" height="1" fill="var(--phi-outline)"/><rect x="7" y="6" width="2" height="1" fill="var(--phi-outline)"/><rect x="39" y="6" width="2" height="1" fill="var(--phi-outline)"/><rect x="6" y="7" width="2" height="1" fill="var(--phi-outline)"/><rect x="40" y="7" width="2" height="1" fill="var(--phi-outline)"/><rect x="5" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="41" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="4" y="9" width="2" height="1" fill="var(--phi-outline)"/><rect x="16" y="9" width="5" height="1" fill="var(--phi-outline)"/><rect x="27" y="9" width="5" height="1" fill="var(--phi-outline)"/><rect x="42" y="9" width="2" height="1" fill="var(--phi-outline)"/><rect x="4" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="15" y="10" width="2" height="1" fill="var(--phi-outline)"/><rect x="20" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="31" y="10" width="2" height="1" fill="var(--phi-outline)"/><rect x="43" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="11" width="3" height="1" fill="var(--phi-outline)"/><rect x="13" y="11" width="3" height="1" fill="var(--phi-outline)"/><rect x="20" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="32" y="11" width="3" height="1" fill="var(--phi-outline)"/><rect x="43" y="11" width="3" height="1" fill="var(--phi-outline)"/><rect x="2" y="12" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="12" width="2" height="1" fill="var(--phi-outline)"/><rect x="20" y="12" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="12" width="1" height="1" fill="var(--phi-outline)"/><rect x="34" y="12" width="2" height="1" fill="var(--phi-outline)"/><rect x="45" y="12" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="13" width="1" height="1" fill="var(--phi-outline)"/><rect x="11" y="13" width="2" height="1" fill="var(--phi-outline)"/><rect x="20" y="13" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="13" width="1" height="1" fill="var(--phi-outline)"/><rect x="35" y="13" width="2" height="1" fill="var(--phi-outline)"/><rect x="45" y="13" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="14" width="1" height="1" fill="var(--phi-outline)"/><rect x="10" y="14" width="2" height="1" fill="var(--phi-outline)"/><rect x="20" y="14" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="14" width="1" height="1" fill="var(--phi-outline)"/><rect x="36" y="14" width="2" height="1" fill="var(--phi-outline)"/><rect x="45" y="14" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="15" width="3" height="1" fill="var(--phi-outline)"/><rect x="9" y="15" width="2" height="1" fill="var(--phi-outline)"/><rect x="20" y="15" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="15" width="1" height="1" fill="var(--phi-outline)"/><rect x="37" y="15" width="2" height="1" fill="var(--phi-outline)"/><rect x="45" y="15" width="3" height="1" fill="var(--phi-outline)"/><rect x="0" y="16" width="1" height="1" fill="var(--phi-outline)"/><rect x="9" y="16" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="16" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="16" width="1" height="1" fill="var(--phi-outline)"/><rect x="38" y="16" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="16" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="17" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="17" width="2" height="1" fill="var(--phi-outline)"/><rect x="20" y="17" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="17" width="1" height="1" fill="var(--phi-outline)"/><rect x="38" y="17" width="2" height="1" fill="var(--phi-outline)"/><rect x="47" y="17" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="18" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="18" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="18" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="18" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="18" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="18" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="19" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="19" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="19" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="19" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="19" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="19" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="20" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="20" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="20" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="20" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="20" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="20" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="21" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="21" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="21" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="21" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="21" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="21" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="22" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="22" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="22" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="22" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="22" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="22" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="23" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="23" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="23" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="23" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="23" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="23" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="24" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="24" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="24" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="24" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="24" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="24" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="25" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="25" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="25" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="25" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="25" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="25" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="26" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="26" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="26" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="26" width="1" height="1" fill="var(--phi-outline)"/><rect x="39" y="26" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="26" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="27" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="27" width="2" height="1" fill="var(--phi-outline)"/><rect x="20" y="27" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="27" width="1" height="1" fill="var(--phi-outline)"/><rect x="38" y="27" width="2" height="1" fill="var(--phi-outline)"/><rect x="47" y="27" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="28" width="1" height="1" fill="var(--phi-outline)"/><rect x="9" y="28" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="28" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="28" width="1" height="1" fill="var(--phi-outline)"/><rect x="38" y="28" width="1" height="1" fill="var(--phi-outline)"/><rect x="47" y="28" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="29" width="2" height="1" fill="var(--phi-outline)"/><rect x="9" y="29" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="29" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="29" width="1" height="1" fill="var(--phi-outline)"/><rect x="38" y="29" width="1" height="1" fill="var(--phi-outline)"/><rect x="46" y="29" width="2" height="1" fill="var(--phi-outline)"/><rect x="1" y="30" width="1" height="1" fill="var(--phi-outline)"/><rect x="9" y="30" width="3" height="1" fill="var(--phi-outline)"/><rect x="20" y="30" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="30" width="1" height="1" fill="var(--phi-outline)"/><rect x="36" y="30" width="3" height="1" fill="var(--phi-outline)"/><rect x="46" y="30" width="1" height="1" fill="var(--phi-outline)"/><rect x="1" y="31" width="2" height="1" fill="var(--phi-outline)"/><rect x="11" y="31" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="31" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="31" width="1" height="1" fill="var(--phi-outline)"/><rect x="36" y="31" width="1" height="1" fill="var(--phi-outline)"/><rect x="45" y="31" width="2" height="1" fill="var(--phi-outline)"/><rect x="2" y="32" width="1" height="1" fill="var(--phi-outline)"/><rect x="11" y="32" width="3" height="1" fill="var(--phi-outline)"/><rect x="20" y="32" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="32" width="1" height="1" fill="var(--phi-outline)"/><rect x="34" y="32" width="3" height="1" fill="var(--phi-outline)"/><rect x="45" y="32" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="33" width="2" height="1" fill="var(--phi-outline)"/><rect x="13" y="33" width="3" height="1" fill="var(--phi-outline)"/><rect x="20" y="33" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="33" width="1" height="1" fill="var(--phi-outline)"/><rect x="32" y="33" width="3" height="1" fill="var(--phi-outline)"/><rect x="44" y="33" width="2" height="1" fill="var(--phi-outline)"/><rect x="3" y="34" width="1" height="1" fill="var(--phi-outline)"/><rect x="15" y="34" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="34" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="34" width="1" height="1" fill="var(--phi-outline)"/><rect x="32" y="34" width="1" height="1" fill="var(--phi-outline)"/><rect x="44" y="34" width="1" height="1" fill="var(--phi-outline)"/><rect x="3" y="35" width="2" height="1" fill="var(--phi-outline)"/><rect x="15" y="35" width="6" height="1" fill="var(--phi-outline)"/><rect x="27" y="35" width="6" height="1" fill="var(--phi-outline)"/><rect x="43" y="35" width="2" height="1" fill="var(--phi-outline)"/><rect x="4" y="36" width="3" height="1" fill="var(--phi-outline)"/><rect x="41" y="36" width="3" height="1" fill="var(--phi-outline)"/><rect x="6" y="37" width="1" height="1" fill="var(--phi-outline)"/><rect x="41" y="37" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="38" width="3" height="1" fill="var(--phi-outline)"/><rect x="39" y="38" width="3" height="1" fill="var(--phi-outline)"/><rect x="8" y="39" width="3" height="1" fill="var(--phi-outline)"/><rect x="37" y="39" width="3" height="1" fill="var(--phi-outline)"/><rect x="10" y="40" width="1" height="1" fill="var(--phi-outline)"/><rect x="37" y="40" width="1" height="1" fill="var(--phi-outline)"/><rect x="10" y="41" width="4" height="1" fill="var(--phi-outline)"/><rect x="34" y="41" width="4" height="1" fill="var(--phi-outline)"/><rect x="13" y="42" width="2" height="1" fill="var(--phi-outline)"/><rect x="33" y="42" width="2" height="1" fill="var(--phi-outline)"/><rect x="14" y="43" width="7" height="1" fill="var(--phi-outline)"/><rect x="27" y="43" width="7" height="1" fill="var(--phi-outline)"/><rect x="20" y="44" width="2" height="1" fill="var(--phi-outline)"/><rect x="26" y="44" width="2" height="1" fill="var(--phi-outline)"/><rect x="21" y="45" width="1" height="1" fill="var(--phi-outline)"/><rect x="26" y="45" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="46" width="2" height="1" fill="var(--phi-outline)"/><rect x="26" y="46" width="2" height="1" fill="var(--phi-outline)"/><rect x="20" y="47" width="1" height="1" fill="var(--phi-outline)"/><rect x="27" y="47" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="48" width="3" height="1" fill="var(--phi-outline)"/><rect x="27" y="48" width="3" height="1" fill="var(--phi-outline)"/><rect x="17" y="49" width="2" height="1" fill="var(--phi-outline)"/><rect x="29" y="49" width="2" height="1" fill="var(--phi-outline)"/><rect x="17" y="50" width="1" height="1" fill="var(--phi-outline)"/><rect x="30" y="50" width="1" height="1" fill="var(--phi-outline)"/><rect x="17" y="51" width="2" height="1" fill="var(--phi-outline)"/><rect x="29" y="51" width="2" height="1" fill="var(--phi-outline)"/><rect x="18" y="52" width="1" height="1" fill="var(--phi-outline)"/><rect x="29" y="52" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="53" width="3" height="1" fill="var(--phi-outline)"/><rect x="27" y="53" width="3" height="1" fill="var(--phi-outline)"/><rect x="20" y="54" width="2" height="1" fill="var(--phi-outline)"/><rect x="26" y="54" width="2" height="1" fill="var(--phi-outline)"/><rect x="21" y="55" width="6" height="1" fill="var(--phi-outline)"/><rect x="21" y="1" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="15" y="2" width="18" height="1" fill="var(--phi-body-hi)"/><rect x="14" y="3" width="20" height="1" fill="var(--phi-body-hi)"/><rect x="12" y="4" width="1" height="1" fill="var(--phi-body-hi)"/><rect x="14" y="4" width="20" height="1" fill="var(--phi-body-hi)"/><rect x="35" y="4" width="1" height="1" fill="var(--phi-body-hi)"/><rect x="11" y="5" width="26" height="1" fill="var(--phi-body-hi)"/><rect x="9" y="6" width="30" height="1" fill="var(--phi-body-hi)"/><rect x="8" y="7" width="32" height="1" fill="var(--phi-body-hi)"/><rect x="7" y="8" width="34" height="1" fill="var(--phi-body-hi)"/><rect x="6" y="9" width="10" height="1" fill="var(--phi-body-hi)"/><rect x="21" y="9" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="32" y="9" width="10" height="1" fill="var(--phi-body-hi)"/><rect x="5" y="10" width="10" height="1" fill="var(--phi-body-hi)"/><rect x="21" y="10" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="33" y="10" width="10" height="1" fill="var(--phi-body-hi)"/><rect x="5" y="11" width="8" height="1" fill="var(--phi-body-hi)"/><rect x="21" y="11" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="35" y="11" width="8" height="1" fill="var(--phi-body-hi)"/><rect x="3" y="12" width="9" height="1" fill="var(--phi-body-hi)"/><rect x="21" y="12" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="36" y="12" width="9" height="1" fill="var(--phi-body-hi)"/><rect x="3" y="13" width="8" height="1" fill="var(--phi-body-hi)"/><rect x="21" y="13" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="37" y="13" width="8" height="1" fill="var(--phi-body-hi)"/><rect x="3" y="14" width="7" height="1" fill="var(--phi-body-hi)"/><rect x="21" y="14" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="38" y="14" width="7" height="1" fill="var(--phi-body-hi)"/><rect x="3" y="15" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="21" y="15" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="39" y="15" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="1" y="16" width="8" height="1" fill="var(--phi-body-hi)"/><rect x="21" y="16" width="6" height="1" fill="var(--phi-body-hi)"/><rect x="39" y="16" width="8" height="1" fill="var(--phi-body-hi)"/><rect x="1" y="17" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="17" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="17" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="18" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="18" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="18" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="19" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="19" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="19" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="20" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="20" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="20" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="21" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="21" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="21" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="22" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="22" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="22" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="23" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="23" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="23" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="24" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="24" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="24" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="25" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="25" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="25" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="26" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="26" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="26" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="27" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="27" width="6" height="1" fill="var(--phi-body)"/><rect x="40" y="27" width="7" height="1" fill="var(--phi-body)"/><rect x="1" y="28" width="8" height="1" fill="var(--phi-body)"/><rect x="21" y="28" width="6" height="1" fill="var(--phi-body)"/><rect x="39" y="28" width="8" height="1" fill="var(--phi-body)"/><rect x="2" y="29" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="29" width="6" height="1" fill="var(--phi-body)"/><rect x="39" y="29" width="7" height="1" fill="var(--phi-body)"/><rect x="2" y="30" width="7" height="1" fill="var(--phi-body)"/><rect x="21" y="30" width="6" height="1" fill="var(--phi-body)"/><rect x="39" y="30" width="7" height="1" fill="var(--phi-body)"/><rect x="3" y="31" width="8" height="1" fill="var(--phi-body)"/><rect x="21" y="31" width="6" height="1" fill="var(--phi-body)"/><rect x="37" y="31" width="8" height="1" fill="var(--phi-body)"/><rect x="3" y="32" width="8" height="1" fill="var(--phi-body)"/><rect x="21" y="32" width="6" height="1" fill="var(--phi-body)"/><rect x="37" y="32" width="8" height="1" fill="var(--phi-body)"/><rect x="4" y="33" width="9" height="1" fill="var(--phi-body)"/><rect x="21" y="33" width="6" height="1" fill="var(--phi-body)"/><rect x="35" y="33" width="9" height="1" fill="var(--phi-body)"/><rect x="4" y="34" width="11" height="1" fill="var(--phi-body)"/><rect x="21" y="34" width="6" height="1" fill="var(--phi-body)"/><rect x="33" y="34" width="11" height="1" fill="var(--phi-body)"/><rect x="5" y="35" width="10" height="1" fill="var(--phi-body)"/><rect x="21" y="35" width="6" height="1" fill="var(--phi-body)"/><rect x="33" y="35" width="10" height="1" fill="var(--phi-body)"/><rect x="7" y="36" width="34" height="1" fill="var(--phi-body)"/><rect x="7" y="37" width="34" height="1" fill="var(--phi-body)"/><rect x="9" y="38" width="30" height="1" fill="var(--phi-body)"/><rect x="11" y="39" width="26" height="1" fill="var(--phi-body)"/><rect x="11" y="40" width="26" height="1" fill="var(--phi-body)"/><rect x="14" y="41" width="20" height="1" fill="var(--phi-body)"/><rect x="15" y="42" width="18" height="1" fill="var(--phi-body)"/><rect x="21" y="43" width="6" height="1" fill="var(--phi-body)"/><rect x="22" y="44" width="4" height="1" fill="var(--phi-body)"/><rect x="22" y="45" width="4" height="1" fill="var(--phi-body-shadow)"/><rect x="22" y="46" width="4" height="1" fill="var(--phi-body-shadow)"/><rect x="21" y="47" width="6" height="1" fill="var(--phi-body-shadow)"/><rect x="21" y="48" width="6" height="1" fill="var(--phi-body-shadow)"/><rect x="19" y="49" width="10" height="1" fill="var(--phi-body-shadow)"/><rect x="18" y="50" width="12" height="1" fill="var(--phi-body-shadow)"/><rect x="19" y="51" width="10" height="1" fill="var(--phi-body-shadow)"/><rect x="19" y="52" width="10" height="1" fill="var(--phi-body-shadow)"/><rect x="21" y="53" width="6" height="1" fill="var(--phi-body-shadow)"/><rect x="22" y="54" width="4" height="1" fill="var(--phi-body-shadow)"/></svg>'
    + '<svg class="phi-part phi-hand phi-hand-right" viewBox="0 0 13 16" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="6" y="0" width="5" height="1" fill="var(--phi-outline)"/><rect x="5" y="1" width="2" height="1" fill="var(--phi-outline)"/><rect x="10" y="1" width="1" height="1" fill="var(--phi-outline)"/><rect x="5" y="2" width="1" height="1" fill="var(--phi-outline)"/><rect x="10" y="2" width="2" height="1" fill="var(--phi-outline)"/><rect x="3" y="3" width="3" height="1" fill="var(--phi-outline)"/><rect x="11" y="3" width="1" height="1" fill="var(--phi-outline)"/><rect x="3" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="11" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="5" width="2" height="1" fill="var(--phi-outline)"/><rect x="11" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="6" width="3" height="1" fill="var(--phi-outline)"/><rect x="11" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="10" y="7" width="3" height="1" fill="var(--phi-outline)"/><rect x="0" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="9" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="9" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="12" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="12" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="13" width="3" height="1" fill="var(--phi-outline)"/><rect x="9" y="13" width="1" height="1" fill="var(--phi-outline)"/><rect x="11" y="13" width="2" height="1" fill="var(--phi-outline)"/><rect x="2" y="14" width="2" height="1" fill="var(--phi-outline)"/><rect x="9" y="14" width="3" height="1" fill="var(--phi-outline)"/><rect x="3" y="15" width="7" height="1" fill="var(--phi-outline)"/><rect x="7" y="1" width="3" height="1" fill="var(--phi-body-hi)"/><rect x="6" y="2" width="4" height="1" fill="var(--phi-body-hi)"/><rect x="6" y="3" width="5" height="1" fill="var(--phi-body-hi)"/><rect x="4" y="4" width="7" height="1" fill="var(--phi-body-hi)"/><rect x="4" y="5" width="7" height="1" fill="var(--phi-body)"/><rect x="3" y="6" width="8" height="1" fill="var(--phi-body)"/><rect x="1" y="7" width="9" height="1" fill="var(--phi-body)"/><rect x="1" y="8" width="11" height="1" fill="var(--phi-body)"/><rect x="1" y="9" width="11" height="1" fill="var(--phi-body)"/><rect x="1" y="10" width="11" height="1" fill="var(--phi-body)"/><rect x="1" y="11" width="11" height="1" fill="var(--phi-body)"/><rect x="1" y="12" width="11" height="1" fill="var(--phi-body-shadow)"/><rect x="3" y="13" width="6" height="1" fill="var(--phi-body-shadow)"/><rect x="10" y="13" width="1" height="1" fill="var(--phi-body-shadow)"/><rect x="4" y="14" width="5" height="1" fill="var(--phi-body-shadow)"/></svg>'
    + '<svg class="phi-part phi-hand phi-hand-left" viewBox="0 0 13 16" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="2" y="0" width="5" height="1" fill="var(--phi-outline)"/><rect x="2" y="1" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="1" width="2" height="1" fill="var(--phi-outline)"/><rect x="1" y="2" width="2" height="1" fill="var(--phi-outline)"/><rect x="7" y="2" width="1" height="1" fill="var(--phi-outline)"/><rect x="1" y="3" width="1" height="1" fill="var(--phi-outline)"/><rect x="7" y="3" width="3" height="1" fill="var(--phi-outline)"/><rect x="1" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="9" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="1" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="9" y="5" width="2" height="1" fill="var(--phi-outline)"/><rect x="1" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="10" y="6" width="3" height="1" fill="var(--phi-outline)"/><rect x="0" y="7" width="3" height="1" fill="var(--phi-outline)"/><rect x="12" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="9" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="9" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="12" width="1" height="1" fill="var(--phi-outline)"/><rect x="12" y="12" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="13" width="2" height="1" fill="var(--phi-outline)"/><rect x="3" y="13" width="1" height="1" fill="var(--phi-outline)"/><rect x="10" y="13" width="3" height="1" fill="var(--phi-outline)"/><rect x="1" y="14" width="3" height="1" fill="var(--phi-outline)"/><rect x="9" y="14" width="2" height="1" fill="var(--phi-outline)"/><rect x="3" y="15" width="7" height="1" fill="var(--phi-outline)"/><rect x="3" y="1" width="3" height="1" fill="var(--phi-body-hi)"/><rect x="3" y="2" width="4" height="1" fill="var(--phi-body-hi)"/><rect x="2" y="3" width="5" height="1" fill="var(--phi-body-hi)"/><rect x="2" y="4" width="7" height="1" fill="var(--phi-body-hi)"/><rect x="2" y="5" width="7" height="1" fill="var(--phi-body)"/><rect x="2" y="6" width="8" height="1" fill="var(--phi-body)"/><rect x="3" y="7" width="9" height="1" fill="var(--phi-body)"/><rect x="1" y="8" width="11" height="1" fill="var(--phi-body)"/><rect x="1" y="9" width="11" height="1" fill="var(--phi-body)"/><rect x="1" y="10" width="11" height="1" fill="var(--phi-body)"/><rect x="1" y="11" width="11" height="1" fill="var(--phi-body)"/><rect x="1" y="12" width="11" height="1" fill="var(--phi-body-shadow)"/><rect x="2" y="13" width="1" height="1" fill="var(--phi-body-shadow)"/><rect x="4" y="13" width="6" height="1" fill="var(--phi-body-shadow)"/><rect x="4" y="14" width="5" height="1" fill="var(--phi-body-shadow)"/></svg>'
    + '<svg class="phi-part phi-eyes" viewBox="0 0 25 14" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="0" y="2" width="7" height="1" fill="var(--phi-outline)"/><rect x="18" y="2" width="7" height="1" fill="var(--phi-outline)"/><rect x="0" y="3" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="3" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="3" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="3" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="9" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="9" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="9" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="9" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="18" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="10" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="11" width="2" height="1" fill="var(--phi-outline)"/><rect x="5" y="11" width="2" height="1" fill="var(--phi-outline)"/><rect x="18" y="11" width="2" height="1" fill="var(--phi-outline)"/><rect x="23" y="11" width="2" height="1" fill="var(--phi-outline)"/><rect x="1" y="12" width="5" height="1" fill="var(--phi-outline)"/><rect x="19" y="12" width="5" height="1" fill="var(--phi-outline)"/><rect x="1" y="3" width="5" height="1" fill="var(--phi-eye)"/><rect x="19" y="3" width="5" height="1" fill="var(--phi-eye)"/><rect x="1" y="4" width="5" height="1" fill="var(--phi-eye)"/><rect x="19" y="4" width="5" height="1" fill="var(--phi-eye)"/><rect x="1" y="5" width="5" height="1" fill="var(--phi-eye)"/><rect x="19" y="5" width="5" height="1" fill="var(--phi-eye)"/><rect x="1" y="6" width="5" height="1" fill="var(--phi-eye)"/><rect x="19" y="6" width="5" height="1" fill="var(--phi-eye)"/><rect x="1" y="7" width="5" height="1" fill="var(--phi-eye-dark)"/><rect x="19" y="7" width="5" height="1" fill="var(--phi-eye-dark)"/><rect x="1" y="8" width="5" height="1" fill="var(--phi-eye-dark)"/><rect x="19" y="8" width="5" height="1" fill="var(--phi-eye-dark)"/><rect x="1" y="9" width="5" height="1" fill="var(--phi-eye-dark)"/><rect x="19" y="9" width="5" height="1" fill="var(--phi-eye-dark)"/><rect x="1" y="10" width="5" height="1" fill="var(--phi-eye-dark)"/><rect x="19" y="10" width="5" height="1" fill="var(--phi-eye-dark)"/><rect x="2" y="11" width="3" height="1" fill="var(--phi-eye-dark)"/><rect x="20" y="11" width="3" height="1" fill="var(--phi-eye-dark)"/></svg>'
    + '<svg class="phi-part phi-happy-eyes" viewBox="0 0 25 14" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="2" y="4" width="3" height="1" fill="var(--phi-outline)"/><rect x="1" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="5" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="5" width="3" height="1" fill="var(--phi-eye)"/><rect x="0" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="3" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="1" y="6" width="2" height="1" fill="var(--phi-eye)"/><rect x="4" y="6" width="2" height="1" fill="var(--phi-eye)"/><rect x="0" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="4" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="1" y="7" width="1" height="1" fill="var(--phi-eye-dark)"/><rect x="5" y="7" width="1" height="1" fill="var(--phi-eye-dark)"/><rect x="1" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="5" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="4" width="3" height="1" fill="var(--phi-outline)"/><rect x="19" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="23" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="5" width="3" height="1" fill="var(--phi-eye)"/><rect x="18" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="21" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="19" y="6" width="2" height="1" fill="var(--phi-eye)"/><rect x="22" y="6" width="2" height="1" fill="var(--phi-eye)"/><rect x="18" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="20" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="22" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="24" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="19" y="7" width="1" height="1" fill="var(--phi-eye-dark)"/><rect x="23" y="7" width="1" height="1" fill="var(--phi-eye-dark)"/><rect x="19" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="23" y="8" width="1" height="1" fill="var(--phi-outline)"/></svg>'
    + '<svg class="phi-part phi-lamp phi-lamp-on" viewBox="0 0 16 13" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="4" y="1" width="8" height="1" fill="var(--phi-outline)"/><rect x="3" y="2" width="2" height="1" fill="var(--phi-outline)"/><rect x="11" y="2" width="2" height="1" fill="var(--phi-outline)"/><rect x="2" y="3" width="2" height="1" fill="var(--phi-outline)"/><rect x="12" y="3" width="2" height="1" fill="var(--phi-outline)"/><rect x="2" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="13" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="13" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="13" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="13" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="12" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="3" y="9" width="3" height="1" fill="var(--phi-outline)"/><rect x="10" y="9" width="3" height="1" fill="var(--phi-outline)"/><rect x="4" y="10" width="2" height="1" fill="var(--phi-outline)"/><rect x="10" y="10" width="2" height="1" fill="var(--phi-outline)"/><rect x="4" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="11" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="4" y="12" width="8" height="1" fill="var(--phi-outline)"/><rect x="5" y="2" width="6" height="1" fill="var(--phi-lamp-on)"/><rect x="4" y="3" width="8" height="1" fill="var(--phi-lamp-on)"/><rect x="3" y="4" width="10" height="1" fill="var(--phi-lamp-on)"/><rect x="3" y="5" width="10" height="1" fill="var(--phi-lamp-on)"/><rect x="3" y="6" width="10" height="1" fill="var(--phi-lamp-on)"/><rect x="3" y="7" width="10" height="1" fill="var(--phi-lamp-on-dark)"/><rect x="4" y="8" width="8" height="1" fill="var(--phi-lamp-on-dark)"/><rect x="6" y="9" width="4" height="1" fill="var(--phi-lamp-on-dark)"/><rect x="6" y="10" width="4" height="1" fill="var(--phi-lamp-on-dark)"/><rect x="5" y="11" width="6" height="1" fill="var(--phi-lamp-on-dark)"/></svg>'
    + '<svg class="phi-part phi-lamp phi-lamp-off" viewBox="0 0 16 13" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="4" y="1" width="8" height="1" fill="var(--phi-outline)"/><rect x="3" y="2" width="2" height="1" fill="var(--phi-outline)"/><rect x="11" y="2" width="2" height="1" fill="var(--phi-outline)"/><rect x="2" y="3" width="2" height="1" fill="var(--phi-outline)"/><rect x="12" y="3" width="2" height="1" fill="var(--phi-outline)"/><rect x="2" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="13" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="13" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="13" y="6" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="13" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="12" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="3" y="9" width="2" height="1" fill="var(--phi-outline)"/><rect x="11" y="9" width="2" height="1" fill="var(--phi-outline)"/><rect x="4" y="10" width="2" height="1" fill="var(--phi-outline)"/><rect x="10" y="10" width="2" height="1" fill="var(--phi-outline)"/><rect x="4" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="11" y="11" width="1" height="1" fill="var(--phi-outline)"/><rect x="4" y="12" width="8" height="1" fill="var(--phi-outline)"/><rect x="5" y="2" width="6" height="1" fill="var(--phi-lamp-off)"/><rect x="4" y="3" width="8" height="1" fill="var(--phi-lamp-off)"/><rect x="3" y="4" width="10" height="1" fill="var(--phi-lamp-off)"/><rect x="3" y="5" width="10" height="1" fill="var(--phi-lamp-off)"/><rect x="3" y="6" width="10" height="1" fill="var(--phi-lamp-off-dark)"/><rect x="3" y="7" width="10" height="1" fill="var(--phi-lamp-off-dark)"/><rect x="4" y="8" width="8" height="1" fill="var(--phi-lamp-off-dark)"/><rect x="5" y="9" width="6" height="1" fill="var(--phi-lamp-off-dark)"/><rect x="6" y="10" width="4" height="1" fill="var(--phi-lamp-off-dark)"/><rect x="5" y="11" width="6" height="1" fill="var(--phi-lamp-off-dark)"/></svg>'
    + '<svg class="phi-part phi-eyes phi-eyes-x" viewBox="0 0 25 14" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" aria-hidden="true" draggable="false"><rect x="0" y="3" width="10" height="1" fill="var(--phi-outline)"/><rect x="15" y="3" width="10" height="1" fill="var(--phi-outline)"/><rect x="0" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="4" width="2" height="1" fill="var(--phi-outline)"/><rect x="6" y="4" width="2" height="1" fill="var(--phi-outline)"/><rect x="9" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="15" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="17" y="4" width="2" height="1" fill="var(--phi-outline)"/><rect x="21" y="4" width="2" height="1" fill="var(--phi-outline)"/><rect x="24" y="4" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="5" width="2" height="1" fill="var(--phi-outline)"/><rect x="3" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="5" width="2" height="1" fill="var(--phi-outline)"/><rect x="15" y="5" width="2" height="1" fill="var(--phi-outline)"/><rect x="18" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="21" y="5" width="1" height="1" fill="var(--phi-outline)"/><rect x="23" y="5" width="2" height="1" fill="var(--phi-outline)"/><rect x="1" y="6" width="2" height="1" fill="var(--phi-outline)"/><rect x="4" y="6" width="2" height="1" fill="var(--phi-outline)"/><rect x="7" y="6" width="2" height="1" fill="var(--phi-outline)"/><rect x="16" y="6" width="2" height="1" fill="var(--phi-outline)"/><rect x="19" y="6" width="2" height="1" fill="var(--phi-outline)"/><rect x="22" y="6" width="2" height="1" fill="var(--phi-outline)"/><rect x="0" y="7" width="2" height="1" fill="var(--phi-outline)"/><rect x="3" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="6" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="8" y="7" width="2" height="1" fill="var(--phi-outline)"/><rect x="15" y="7" width="2" height="1" fill="var(--phi-outline)"/><rect x="18" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="21" y="7" width="1" height="1" fill="var(--phi-outline)"/><rect x="23" y="7" width="2" height="1" fill="var(--phi-outline)"/><rect x="0" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="2" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="6" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="9" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="15" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="17" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="21" y="8" width="2" height="1" fill="var(--phi-outline)"/><rect x="24" y="8" width="1" height="1" fill="var(--phi-outline)"/><rect x="0" y="9" width="10" height="1" fill="var(--phi-outline)"/><rect x="15" y="9" width="10" height="1" fill="var(--phi-outline)"/><rect x="1" y="4" width="1" height="1" fill="var(--phi-error)"/><rect x="4" y="4" width="2" height="1" fill="var(--phi-error)"/><rect x="8" y="4" width="1" height="1" fill="var(--phi-error)"/><rect x="16" y="4" width="1" height="1" fill="var(--phi-error)"/><rect x="19" y="4" width="2" height="1" fill="var(--phi-error)"/><rect x="23" y="4" width="1" height="1" fill="var(--phi-error)"/><rect x="2" y="5" width="1" height="1" fill="var(--phi-error)"/><rect x="4" y="5" width="2" height="1" fill="var(--phi-error)"/><rect x="7" y="5" width="1" height="1" fill="var(--phi-error)"/><rect x="17" y="5" width="1" height="1" fill="var(--phi-error)"/><rect x="19" y="5" width="2" height="1" fill="var(--phi-error)"/><rect x="22" y="5" width="1" height="1" fill="var(--phi-error)"/><rect x="3" y="6" width="1" height="1" fill="var(--phi-error)"/><rect x="6" y="6" width="1" height="1" fill="var(--phi-error)"/><rect x="18" y="6" width="1" height="1" fill="var(--phi-error)"/><rect x="21" y="6" width="1" height="1" fill="var(--phi-error)"/><rect x="2" y="7" width="1" height="1" fill="var(--phi-error)"/><rect x="4" y="7" width="2" height="1" fill="var(--phi-error)"/><rect x="7" y="7" width="1" height="1" fill="var(--phi-error)"/><rect x="17" y="7" width="1" height="1" fill="var(--phi-error)"/><rect x="19" y="7" width="2" height="1" fill="var(--phi-error)"/><rect x="22" y="7" width="1" height="1" fill="var(--phi-error)"/><rect x="1" y="8" width="1" height="1" fill="var(--phi-error)"/><rect x="4" y="8" width="2" height="1" fill="var(--phi-error)"/><rect x="8" y="8" width="1" height="1" fill="var(--phi-error)"/><rect x="16" y="8" width="1" height="1" fill="var(--phi-error)"/><rect x="19" y="8" width="2" height="1" fill="var(--phi-error)"/><rect x="23" y="8" width="1" height="1" fill="var(--phi-error)"/></svg>'
    + '<div class="phi-keyboard" aria-hidden="true">'
    + '<div class="phi-kb-row"><i></i><i></i><i></i><i></i><i></i></div>'
    + '<div class="phi-kb-row"><i></i><i></i><i></i><i></i><i></i></div>'
    + '<div class="phi-kb-row"><i></i><i></i><i></i><i></i><i></i></div>'
    + '</div>'
    + '</div>'
    + '</div>';
  }

  window.PhiPet = {
    init: initPhiPet,
    setMode: setPhiPetMode,
    html: buildPhiPetHtml
  };

  document.querySelectorAll("[data-phi-pet]").forEach(initPhiPet);
})();
