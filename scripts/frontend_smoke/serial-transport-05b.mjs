// 05B 统一传输/错误信封/首正文门/超时槽位 前端行为化回归（2026-12-29）
// 全部用 vm.runInContext 在真实打包产物上跑行为断言（不新增源码字符串字面断言）。
// 注意沙箱约定：window 是独立 loose 代理，全局函数/fetch/setTimeout 桩须打 globalThis 顶层；
// 沙箱默认 setTimeout 不回调，跨毫秒等待一律用外部 Node 真定时器。
import { addFailed, sandbox, vm } from './_runner.mjs';

async function runCase(name, fn) {
  try {
    const ok = await fn();
    if (ok === false) {
      addFailed();
      console.error('❌', name, '-> 返回 false');
    } else {
      console.log('✓', name);
    }
  } catch (e) {
    addFailed();
    console.error('❌', name, '->', (e && e.stack) || (e && e.message) || e);
  }
}

export async function run() {
  sandbox.__realSetTimeout = globalThis.setTimeout;
  try {
    await runCase('05B：未知模型 role 不再静默落 descriptor_model，思考档也不混给 agent', () => {
      return vm.runInContext(`(() => {
        const m = getActiveModelForRole('bogus_role_05b');
        const t = getSlotThinkingForRole('bogus_role_05b');
        if (m !== null) throw new Error('未知 role 应返回 null：' + JSON.stringify(m));
        if (t !== '') throw new Error('未知 role 思考档应返回空串：' + JSON.stringify(t));
        return true;
      })()`, sandbox);
    });

    await runCase('05B：proxyChatWithModel 非 2xx 抛带 code/retryable/upstreamStatus 的结构化错误', () => {
      return vm.runInContext(`(async () => {
        const origFetch = globalThis.fetch;
        const origSync = syncModelsConfigBeforeSend;
        try {
          globalThis.fetch = async () => ({
            ok: false, status: 429,
            text: async () => JSON.stringify({ detail: '上游返回 429: too many', code: 'upstream_rate_limit', retryable: true, upstreamStatus: 429, retryAfter: 3 }),
          });
          let err = null;
          try { await proxyChatWithModel({ provider: 'deepseek', model: 'm', id: 'm1', baseUrl: 'https://api.deepseek.com' }, { messages: [], stream: false }); }
          catch (e) { err = e; }
          if (!err || err.code !== 'upstream_rate_limit' || err.retryable !== true || err.upstreamStatus !== 429 || err.status !== 429) {
            throw new Error('结构化字段缺失：' + JSON.stringify(err && { code: err.code, retryable: err.retryable, status: err.status, u: err.upstreamStatus }));
          }
          if (!err.message.includes('上游返回 429') || err.message.includes('{"detail"')) throw new Error('错误文案应含中文 detail 而非截断 JSON：' + err.message);
          return true;
        } finally {
          globalThis.fetch = origFetch;
          syncModelsConfigBeforeSend = origSync;
        }
      })()`, sandbox);
    });

    await runCase('05B：quiz _readModelStream 接 code/detail、reasoning 不混正文；_quizFriendlyError 按 code 分流', () => {
      return vm.runInContext(`(async () => {
        const enc = new TextEncoder();
        const mk = (lines) => {
          const chunks = lines.map(l => enc.encode(l + '\\n\\n'));
          let i = 0;
          return { body: { getReader: () => ({ async read() { return i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }; }, cancel() {} }) } };
        };
        let err = null;
        try {
          await _readModelStream(mk([
            'data: {"choices":[{"delta":{"reasoning_content":"思考甲"}}]}',
            'data: {"error":500,"detail":"上游断流原因中文","code":"upstream_disconnect","retryable":true}',
          ]));
        } catch (e) { err = e; }
        if (!err || err.code !== 'upstream_disconnect' || err.retryable !== true || !err.message.includes('上游断流原因中文')) {
          throw new Error('流错误帧 detail/code 读取不符：' + (err && err.message) + ' code=' + (err && err.code));
        }
        const normal = await _readModelStream(mk([
          'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}',
          'data: {"choices":[{"delta":{"content":"正文"}}]}',
          'data: [DONE]',
        ]));
        if (normal !== '正文') throw new Error('正常流只应返回 content：' + normal);
        if (!_quizFriendlyError({ message: 'x', code: 'upstream_auth' }).includes('API Key')) throw new Error('upstream_auth 应按 code 给密钥提示');
        if (!_quizFriendlyError({ message: 'x', code: 'upstream_rate_limit' }).includes('429')) throw new Error('upstream_rate_limit 应按 code 给限流提示');
        const ab = new Error('This operation was aborted'); ab.name = 'AbortError';
        if (_quizFriendlyError(ab) !== '已手动停止') throw new Error('手动 AbortError 不应误报请求超时：' + _quizFriendlyError(ab));
        return true;
      })()`, sandbox);
    });

    await runCase('05B：_quizAbortGuard 不在创建时抢跑空闲表，arm 后才计 190s 空闲', () => {
      return vm.runInContext(`(() => {
        const origSet = globalThis.setTimeout, origClear = globalThis.clearTimeout;
        const timers = new Map();
        let seq = 0;
        globalThis.setTimeout = (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; };
        globalThis.clearTimeout = (id) => { timers.delete(id); };
        try {
          const ctrl = { aborted: false, abort() { this.aborted = true; } };
          const guard = _quizAbortGuard(ctrl);
          const delays = [...timers.values()].map(t => t.ms);
          if (delays.includes(190000)) throw new Error('guard 创建时即起空闲表抢跑：' + delays.join(','));
          guard.arm();
          const idleAfter = [...timers.values()].find(t => t.ms === 190000);
          if (!idleAfter) throw new Error('arm 后应有 190000ms 空闲计时器');
          guard.bump();
          guard.dispose();
          if (ctrl.aborted) throw new Error('未触发超时不应 abort');
          return true;
        } finally {
          globalThis.setTimeout = origSet;
          globalThis.clearTimeout = origClear;
        }
      })()`, sandbox);
    });

    await runCase('05B：带图去图重发仅认 413/图片相关 4xx，401/403/429/普通参数 400 绝不重发', async () => {
      return await vm.runInContext(`(async () => {
        const origToast = showToast;
        try {
          globalThis.showToast = () => {};
          const cases = [
            { e: Object.assign(new Error('API 401: invalid key'), { status: 401, code: 'upstream_auth', upstreamStatus: 401 }), retry: false, label: '401' },
            { e: Object.assign(new Error('API 403: forbidden'), { status: 403 }), retry: false, label: '403' },
            { e: Object.assign(new Error('API 429: rate'), { status: 429 }), retry: false, label: '429' },
            { e: Object.assign(new Error('API 400: messages bad role'), { status: 400, code: 'upstream_bad_request' }), retry: false, label: '非图片400' },
            { e: Object.assign(new Error('API 502: wrapped 401'), { status: 502, upstreamStatus: 401, code: 'upstream_auth' }), retry: false, label: '包装上游401' },
            { e: Object.assign(new Error('API 413: too large'), { status: 413 }), retry: true, label: '413' },
            { e: Object.assign(new Error('API 400: invalid image format'), { status: 400 }), retry: true, label: '图片格式400' },
            { e: Object.assign(new Error('API 502: 上游返回 400: image_url unsupported'), { status: 502, upstreamStatus: 400 }), retry: true, label: '包装图片400' },
          ];
          for (const c of cases) {
            let calls = [];
            const send = async (imgs) => {
              calls.push(imgs);
              if (imgs) throw c.e;
              return { ok: true };
            };
            let threw = false;
            try { await _sendWithImagesFallback(['data:image/png;base64,AAA'], send); } catch (e) { threw = true; }
            if (c.retry && (calls.length !== 2 || calls[1] !== null || threw)) {
              throw new Error(c.label + ' 应去图重发一次成功，实际 calls=' + calls.length);
            }
            if (!c.retry && (calls.length !== 1 || !threw)) {
              throw new Error(c.label + ' 不应去图重发且应原样抛错，实际 calls=' + calls.length + ' threw=' + threw);
            }
          }
          return true;
        } finally {
          showToast = origToast;
        }
      })()`, sandbox);
    });

    await runCase('05B：#616 5c 边界——401/403/400 不驱动 viz html→agent 跨模型兜底；collectStreamText 挂 partial', async () => {
      return await vm.runInContext(`(async () => {
        const enc = new TextEncoder();
        const mkSse = (frames) => {
          let i = 0;
          return { body: { getReader: () => ({
            async read() { return i < frames.length ? { done: false, value: enc.encode(frames[i++]) } : { done: true }; },
            cancel() {},
          }) } };
        };
        const origProxy = proxyChatWithModel;
        const opts = { quiet: true, htmlModel: { id: 'h1' }, agentModel: { id: 'a1' }, htmlThinking: 'off', agentThinking: 'off' };
        try {
          for (const failInfo of [
            { status: 502, code: 'upstream_auth', upstreamStatus: 401 },
            { status: 403, code: 'target_forbidden' },
            { status: 502, code: 'upstream_bad_request', upstreamStatus: 400 },
          ]) {
            const calls = [];
            proxyChatWithModel = async (model) => {
              calls.push(model.id);
              const err = new Error('上游拒绝'); err.status = failInfo.status; err.code = failInfo.code; err.upstreamStatus = failInfo.upstreamStatus;
              throw err;
            };
            let err = null;
            try { await _requestVisualizationHtml('源', undefined, undefined, opts); } catch (e) { err = e; }
            if (!err || calls.join(',') !== 'h1') {
              throw new Error('401/403/400 不应跨模型兜底：calls=' + calls.join(',') + ' code=' + failInfo.code);
            }
          }
          proxyChatWithModel = async () => mkSse([
            'data: {"choices":[{"delta":{"content":"前半截"}}]}\\n\\n',
            'data: {"error":502,"detail":"流断了","code":"upstream_disconnect","retryable":true}\\n\\n',
          ]);
          let cErr = null;
          try { await _requestVisualizationHtml('源', undefined, undefined, { ...opts, agentModel: null }); } catch (e) { cErr = e; }
          if (!cErr || cErr.streamPartial !== '前半截' || cErr.code !== 'upstream_disconnect') {
            throw new Error('collectStreamText 应携带 streamPartial 与 code：' + JSON.stringify(cErr && { p: cErr.streamPartial, c: cErr.code }));
          }
          return true;
        } finally {
          proxyChatWithModel = origProxy;
        }
      })()`, sandbox);
    });

    await runCase('05B：主聊天错误帧不混正文/不落库/不提取知识，已收半截标中断保留；纯 reasoning 不回填正文', async () => {
      return await vm.runInContext(`(async () => {
        const enc = new TextEncoder();
        const mkSse = (frames) => {
          let i = 0;
          return { ok: true, body: { getReader: () => ({
            async read() { return i < frames.length ? { done: false, value: enc.encode(frames[i++]) } : { done: true }; },
            cancel() {},
          }) } };
        };
        const saved = {
          proxyChat, getActiveModelForRole, appendMessageToSession, saveCurrentSession,
          autoExtractKnowledge, scheduleVisualizationInBackground, showToast, _consumePendingBranch,
        };
        const histLen = chatHistory.length;
        const toasts = [];
        let extractCalls = 0, vizCalls = 0;
        try {
          getActiveModelForRole = () => ({ provider: 'deepseek', model: 'm', id: 'm1' });
          _consumePendingBranch = () => ({ branchType: 'extend', branchId: 'br05b' });
          appendMessageToSession = async (sid, msg) => { chatHistory.push(msg); };
          saveCurrentSession = async () => {};
          autoExtractKnowledge = () => { extractCalls++; };
          scheduleVisualizationInBackground = () => { vizCalls++; };
          showToast = (m) => { toasts.push(String(m)); };

          // 场景 1：先吐正文「正常半截」再收到 data.error（旧病曾把 ⚠️+detail 拼进正文落库并提取）
          proxyChat = async () => mkSse([
            'data: {"choices":[{"delta":{"content":"正常半截"}}]}\\n\\n',
            'data: {"error":500,"detail":"敏感上游报错文字","code":"upstream_disconnect","retryable":true}\\n\\n',
            'data: [DONE]\\n\\n',
          ]);
          await sendQuick('问一道导数题');
          const added = chatHistory.slice(histLen).filter(m => m && m.role === 'assistant');
          if (added.length !== 1) throw new Error('有正常半截时应保留 1 条中断回答，实际 ' + added.length + ' toasts=' + JSON.stringify(toasts));
          const m1 = added[0];
          if (m1.content !== '正常半截' || !m1.interrupted) throw new Error('保留的应为纯正文半截并标 interrupted：' + JSON.stringify(m1));
          if (m1.content.includes('敏感上游报错文字') || m1.content.includes('⚠️')) throw new Error('错误文本混进了回答正文');
          if (extractCalls !== 0 || vizCalls !== 0) throw new Error('错误中断不应触发知识提取或后台可视化补齐');

          // 场景 2：纯 reasoning 流 → 不得拿思考回填正文、不得落正常回答
          const histLen2 = chatHistory.length;
          proxyChat = async () => mkSse([
            'data: {"choices":[{"delta":{"reasoning_content":"一大段英文推理思维链"}}]}\\n\\n',
            'data: [DONE]\\n\\n',
          ]);
          await sendQuick('再问一次');
          const added2 = chatHistory.slice(histLen2).filter(m => m && m.role === 'assistant');
          if (added2.length !== 0) throw new Error('纯 reasoning 空正文不应落库任何回答');
          if (extractCalls !== 0) throw new Error('纯 reasoning 不应触发知识提取');
          return true;
        } finally {
          proxyChat = saved.proxyChat;
          getActiveModelForRole = saved.getActiveModelForRole;
          appendMessageToSession = saved.appendMessageToSession;
          saveCurrentSession = saved.saveCurrentSession;
          autoExtractKnowledge = saved.autoExtractKnowledge;
          scheduleVisualizationInBackground = saved.scheduleVisualizationInBackground;
          showToast = saved.showToast;
          _consumePendingBranch = saved._consumePendingBranch;
          chatHistory.splice(histLen);
          isStreaming = false;
          streamingAssistant = null;
        }
      })()`, sandbox);
    });

    await runCase('05B：单题解析 fetch 带取消 signal，closeQuiz 立即中止在途请求不烧 token', async () => {
      const RealAC = sandbox.AbortController;
      sandbox.AbortController = globalThis.AbortController;
      try {
        return await vm.runInContext(`(async () => {
          const origFetch = globalThis.fetch, origRender = renderQuiz, origPick = _pickQuizModel, origSync = syncModelsConfigBeforeSend, origAC = globalThis.AbortController;
          const prevState = (typeof quizState !== 'undefined' ? quizState : null);
          try {
            globalThis.AbortController = __abortAC;
            renderQuiz = () => {};
            _pickQuizModel = () => ({ provider: 'deepseek', model: 'm', id: 'm1', baseUrl: 'https://x' });
            syncModelsConfigBeforeSend = async () => {};
            quizState = {
              phase: 'question',
              questions: [{ id: 'q05b', prompt: '导数？', options: [{ key: 'A', text: 'x' }], correctIndex: 0, explanation: '本地解析' }],
              index: 0, explaining: false, explainText: '', explainError: '',
            };
            let capturedSignal = null;
            globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
              capturedSignal = opts && opts.signal;
              if (capturedSignal && typeof capturedSignal.addEventListener === 'function') {
                capturedSignal.addEventListener('abort', () => {
                  const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
                });
              }
            });
            const p = askQuizExplain();
            await new Promise(r => globalThis.__realSetTimeout(r, 15));
            if (!capturedSignal || typeof capturedSignal.aborted !== 'boolean') {
              throw new Error('askQuizExplain 的 fetch 未带 signal');
            }
            closeQuiz();
            await p;
            if (!capturedSignal.aborted) throw new Error('closeQuiz 未中止在途解析请求 signal');
            return true;
          } finally {
            globalThis.fetch = origFetch;
            renderQuiz = origRender;
            _pickQuizModel = origPick;
            syncModelsConfigBeforeSend = origSync;
            globalThis.AbortController = origAC;
            quizState = prevState;
          }
        })()`, Object.assign(sandbox, { __abortAC: globalThis.AbortController }));
      } finally {
        sandbox.AbortController = RealAC;
        delete sandbox.__abortAC;
      }
    });

    await runCase('05B：Φ _harnessErrorToHuman 优先按结构化 code 而非抠中文正则', () => {
      return vm.runInContext(`(() => {
        const fn = _harnessErrorToHuman;
        if (typeof fn !== 'function') throw new Error('缺少 _harnessErrorToHuman');
        if (!fn({ message: '完全不相关文案', code: 'upstream_auth' }).includes('密钥')) throw new Error('code=upstream_auth 应给密钥引导');
        if (!fn({ message: '完全不相关文案', code: 'upstream_timeout' }).includes('超时')) throw new Error('code=upstream_timeout 应给超时文案');
        if (!fn('上游 401 Unauthorized').includes('密钥')) throw new Error('旧字符串入参仍应命中正则兜底');
        return true;
      })()`, sandbox);
    });
  } finally {
    delete sandbox.__realSetTimeout;
  }
}
