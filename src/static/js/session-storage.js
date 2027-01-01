// @ts-check
// 拆自 session.js（会话状态、服务端同步、消息合并与探索网图状态持久化）
    // ====== 多会话管理 ======
    let sessions = {};
    let currentSessionId = null;
    let isStreaming = false;
    let chatHistory = [];
    let abortController = null;

    // ====== 服务端持久化存储层 ======
    let _serverAvailable = null;
    let _serverAvailableCheckedAt = 0;
    // A-10.5：延迟保存/重试队列捕获发起时的账号，重放时显式走捕获值（不读那时全局）
    function _graphCurrentAccountId() {
      try {
        if (typeof phyCurrentAccountId === 'function') return phyCurrentAccountId();
      } catch (e) {}
      return (typeof ACCOUNT_ID !== 'undefined' && ACCOUNT_ID) ? String(ACCOUNT_ID) : 'default';
    }
    const SERVER_CHECK_TTL_MS = 30000; // 失败结果 30 秒后允许重试，避免首轮探测失败被永久缓存

    async function _checkServer() {
      if (_serverAvailable === true) return true;
      if (_serverAvailable === false && (Date.now() - _serverAvailableCheckedAt) < SERVER_CHECK_TTL_MS) return false;
      try {
        const resp = await fetch('/api/sessions', { cache: 'no-cache', signal: AbortSignal.timeout(3000) });
        _serverAvailable = resp.ok;
      } catch {
        _serverAvailable = false;
      }
      _serverAvailableCheckedAt = Date.now();
      console.log('[Storage] Server available:', _serverAvailable);
      return _serverAvailable;
    }

    async function _fetchServerMessagesBatch(sessionIds) {
      if (!sessionIds || sessionIds.length === 0) return {};
      try {
        const resp = await fetch('/api/sessions/messages-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_ids: sessionIds }),
          cache: 'no-cache',
          // 超时兜底（T237）：批量拉取是页面加载链路的第一站，一处挂死会让整轮
          // 同步（含后续切画布）静默停在半路
          signal: AbortSignal.timeout(10000)
        });
        if (resp.ok) {
          const data = await resp.json();
          const map = data && data.messages && typeof data.messages === 'object' && !Array.isArray(data.messages)
            ? data.messages
            : {};
          return map;
        }
      } catch (e) {
        console.warn('[Storage] Batch message fetch failed, falling back to parallel fetches:', e);
      }
      // 旧服务端/异常时退回并行单会话请求，仍比串行快一个数量级
      const entries = await Promise.all(sessionIds.map(async (sid) => {
        try {
          const msgsResp = await fetch(`/api/sessions/${sid}/messages`, { cache: 'no-cache', signal: AbortSignal.timeout(10000) });
          const msgs = msgsResp.ok ? await msgsResp.json() : [];
          return [sid, Array.isArray(msgs) ? msgs : []];
        } catch (e) {
          console.warn('[Storage] Failed to fetch messages for', sid, e);
          return [sid, []];
        }
      }));
      return Object.fromEntries(entries);
    }

    // 页面加载时从服务端同步数据到 localStorage（合并策略：取消息更多的一方）
    // ===== 消息逐条合并（与服务端 msgs_updater 同口径；唯一定义在 server/context.py） =====
    function _messageKey(msg) {
      const ts = msg && msg.timestamp;
      if (typeof ts === 'number' && ts) return 'ts:' + ts;
      // 整条 JSON 不能当身份：服务端保存时会回填 summary，JSON 一变身份就变
      return 'raw:' + ((msg && msg.role) || '') + '|' + ((msg && msg.content) || '');
    }
    function _mergeMessageFields(base, extra) {
      const merged = { ...base };
      for (const [key, value] of Object.entries(extra || {})) {
        const cur = merged[key];
        const empty = cur === undefined || cur === null || cur === '' ||
          (Array.isArray(cur) && cur.length === 0);
        if (empty && value !== null && value !== '') merged[key] = value;
      }
      return merged;
    }
    function _mergeMessageLists(primary, secondary) {
      const byKey = new Map();
      const order = [];
      for (const msg of [...(primary || []), ...(secondary || [])]) {
        if (!msg || typeof msg !== 'object') continue;
        const key = _messageKey(msg);
        if (!byKey.has(key)) { byKey.set(key, { ...msg }); order.push(key); }
        else byKey.set(key, _mergeMessageFields(byKey.get(key), msg));
      }
      const merged = order.map(k => byKey.get(k));
      if (merged.length && merged.every(m => typeof m.timestamp === 'number' && m.timestamp)) {
        merged.sort((a, b) => a.timestamp - b.timestamp);
      }
      return merged;
    }

    // 从服务端拉取并合并（会话元数据/消息/知识/活动指针）。
    // 返回值＝本轮「数据是否确有变化」（T204）：两边已收敛的稳态返回 false，
    // 15 秒轮询据此跳过侧栏/知识面板的全量重建。判据：
    //   - 会话元数据：合并结果与本地原串逐字节不同
    //   - 消息：只拉「服务端 updatedAt 更新或本地消息键缺失」的会话（消息链路
    //     的所有写入点都伴随会话 updatedAt bump 并 upsert 服务端，见
    //     saveCurrentSession——时间戳持平即视为已收敛），合并结果与本地不同才写
    //   - 知识：合并结果与本地不同才写
    // 调用方不得把它当「服务端可用性」用（服务端可达但无变化也是 false）。
    async function _syncFromServer() {
      _lastSyncOk = false;
      // T271：删除进行中让位——本轮同步的旧名单快照会把刚删的画布并集回本地
      if (_sessionDeletionBusy) return false;
      // T70：不再先 _checkServer() 单独探活（它自己也 GET /api/sessions）再全量拉
      // 一遍——首个请求本身就是探活。启动与 15 秒轮询各少一次重复请求（此前
      // /api/sessions 每轮 ×2）。服务端可用性沿用 _checkServer 的结果缓存字段，
      // 其余调用方（_postToServer 等）行为不变。
      if (typeof /** @type {any} */ (window).waitForKnowledgeSave === 'function') {
        await /** @type {any} */ (window).waitForKnowledgeSave();
      }
      if (typeof /** @type {any} */ (window).waitForFormulaSave === 'function') {
        await /** @type {any} */ (window).waitForFormulaSave();
      }
      let mergedSessions = null;  // T78：本轮回合后的会话全集，供 current 指针判悬空用
      let changed = false;        // T204：本轮是否确有数据落盘变化（决定返回值）
      let uploadFailed = false;   // 本轮向服务端补传/收敛上传是否失败（失败时不缓存摘要）
      try {
        const [sessResp, knowResp, currResp, delResp, kdelResp, fdelResp] = await Promise.all([
          fetch('/api/sessions', { cache: 'no-cache', signal: AbortSignal.timeout(3000) }),
          fetch('/api/knowledge', { cache: 'no-cache', signal: AbortSignal.timeout(10000) }),
          fetch('/api/kv/phymathia_current_session', { cache: 'no-cache', signal: AbortSignal.timeout(10000) }),
          // T271：已删会话登记表——本地残留按它清。自带 catch 落 null：这条新
          // 端点网络挂了不该拖垮整轮同步（404/非 ok 走 delResp.ok 判断跳过）
          fetch('/api/sessions/deleted-ids', { cache: 'no-cache', signal: AbortSignal.timeout(3000) }).catch(() => null),
          // 526：已删知识条目登记表——知识残留副本按它清（服务端侧同款纪律）
          fetch('/api/knowledge/deleted-ids', { cache: 'no-cache', signal: AbortSignal.timeout(3000) }).catch(() => null),
          // 537：已删公式条目登记表——公式残留副本按它清（服务端侧同款纪律）
          fetch('/api/formulas/deleted-ids', { cache: 'no-cache', signal: AbortSignal.timeout(3000) }).catch(() => null),
        ]);
        _serverAvailable = sessResp.ok;
        _serverAvailableCheckedAt = Date.now();
        if (!_serverAvailable) {
          console.log('[Storage] Server available:', false);
          return false;
        }
        if (sessResp.ok) {
          const serverSessions = await sessResp.json();
          const localSessionsRaw = localStorage.getItem(STORAGE_KEY_SESSIONS);
          const localSessions = localSessionsRaw ? JSON.parse(localSessionsRaw) : {};
          // T271：按服务端墓碑清本地残留（删除竞态写回的名单条目、兄弟标签页删掉
          // 的画布）。必须在并集合并前剔除——并集策略会把这类 id 永远留在本地名单
          // 里（残留清理循环只删消息键、从不删名单条目）。内存副本一并清：另一标
          // 签页清理过 localStorage 而本页内存未刷新时，下面对不上就不写盘、changed
          // 也不会亮，旧副本会一直留在侧栏并被保存链写回。当前画布是墓碑时按既有
          // 落点切走（同本页删除的收尾）。
          if (delResp && delResp.ok) {
            try {
              const delData = await delResp.json();
              const delMap = (delData && delData.deleted && typeof delData.deleted === 'object') ? delData.deleted : null;
              if (delMap) {
                _tombstonedSids.clear();
                for (const dsid of Object.keys(delMap)) _tombstonedSids.add(dsid);
                let currentTombstoned = false;
                for (const dsid of Object.keys(delMap)) {
                  if (localSessions[dsid]) {
                    delete localSessions[dsid];
                    localStorage.removeItem('phymathia_msgs_' + dsid);
                    localStorage.removeItem('phymathia_graph_' + dsid);
                    // T342：history 键同批回收（与「清空所有画布」startsWith('phymathia_graph_') 口径对齐）
                    localStorage.removeItem('phymathia_graph_history_' + dsid);
                    changed = true;
                  }
                  if (sessions[dsid]) {
                    delete sessions[dsid];
                    changed = true;
                  }
                  if (currentSessionId === dsid) currentTombstoned = true;
                }
                if (currentTombstoned && !isStreaming) _switchAfterCurrentDeleted();
              }
            } catch (e) { console.warn('[Storage] Tombstone cleanup failed:', e); }
          }
          const localSessionIds = Object.keys(localSessions);
          const serverSessionIds = Object.keys(serverSessions);
          // T348：LRU 只能删「服务端已确认存在」的会话缓存——本地独有且还没上传成功的
          // 画布是唯一副本，删了就真丢。每轮同步刷新一次确认集。
          _serverKnownLocalCacheSids = new Set(serverSessionIds);

          // 合并策略：session 取并集，同 ID 以 updatedAt 更新的为准
          const merged = { ...localSessions };
          for (const sid of serverSessionIds) {
            if (!merged[sid]) {
              merged[sid] = serverSessions[sid];
            } else {
              const localTime = merged[sid].updatedAt || 0;
              const serverTime = serverSessions[sid].updatedAt || 0;
              if (serverTime > localTime) merged[sid] = serverSessions[sid];
            }
          }
          // T204：与本地原串一致就不写盘、不计变化（{...local} 保序，稳态下逐字节相同）
          const mergedSessionsJson = JSON.stringify(merged);
          if (mergedSessionsJson !== localSessionsRaw) {
            safeLocalStorageSet(STORAGE_KEY_SESSIONS, mergedSessionsJson);
            changed = true;
          }
          mergedSessions = merged;

          // 合并消息（T204：只拉「服务端可能有新消息」的会话）。此前每轮批量拉
          // 全部会话消息＋每会话 3 次全量 stringify，稳态下全是空转。判据：会话
          // updatedAt 服务端更新（消息链路的写入点都会 bump 它），或本地消息键
          // 缺失（首次落库/被清，须从服务端补全——时间戳帮不上忙）。
          // T348：本地消息缓存缺失只在「保留窗口内」补拉——LRU 清掉的旧会话若每轮
          // 同步都回拉，空间立刻涨回去。切回旧画布时 switchToSession 按需单独拉。
          const lruKeepSids = _localCacheKeepSids(merged,
            currentSessionId || localStorage.getItem(STORAGE_KEY_CURRENT),
            (typeof _streamingSessionId === 'function' ? _streamingSessionId() : ''),
            SESSION_LOCAL_CACHE_KEEP);
          const pullIds = [];
          // C-1：停 T356 _serverMsgGapSids 补传循环（图为主事实源，服务端 /messages-batch
          // 已由图投影器派生，不再需要反向补传旧消息文件）。
          _serverMsgGapSids.clear();
          for (const sid of serverSessionIds) {
            const localTime = (localSessions[sid] && localSessions[sid].updatedAt) || 0;
            if ((serverSessions[sid].updatedAt || 0) > localTime
              || (localStorage.getItem('phymathia_msgs_' + sid) === null && lruKeepSids.has(sid))) {
              pullIds.push(sid);
            }
          }
          // T305：图内容量批拉与消息批量拉取并行（图状态按需加载，空徽标需要
          // 服务端口径才不会误伤「有内容未加载」的画布）
          const [serverMessages, serverGraphStats] = await Promise.all([
            _fetchServerMessagesBatch(pullIds),
            _fetchServerGraphStats(serverSessionIds),
          ]);
          for (const [sid, st] of Object.entries(serverGraphStats)) {
            const prev = _serverGraphStats.get(sid);
            if (JSON.stringify(prev || null) !== JSON.stringify(st)) {
              _serverGraphStats.set(sid, st);
              _emptyBadgeCache.delete(sid);
              _badgeDirty = true;
            }
          }
          // 服务端已不存在的会话：口径表同步清掉，别拿旧结论给已删画布留徽标
          for (const sid of Array.from(_serverGraphStats.keys())) {
            if (!(sid in serverSessions)) { _serverGraphStats.delete(sid); _badgeDirty = true; }
          }
          _lastServerSessionIds = new Set(serverSessionIds);
          const allSessionIds = new Set([...localSessionIds, ...serverSessionIds]);
          for (const sid of allSessionIds) {
            try {
              const isServerSession = serverSessionIds.includes(sid);
              if (isServerSession && !pullIds.includes(sid)) continue;
              const localMsgsRaw = localStorage.getItem('phymathia_msgs_' + sid);
              const localMsgs = localMsgsRaw ? JSON.parse(localMsgsRaw) : [];

              if (isServerSession) {
                // C-1：服务端 /messages-batch 来自画布图投影器；直接以服务端投影刷新本地
                // 读取缓存，不再做并集回传 POST /messages（彻底停双写与防已删消息复活）。
                const serverMsgs = Array.isArray(serverMessages[sid]) ? serverMessages[sid] : [];
                const nextJson = JSON.stringify(serverMsgs);
                if (nextJson !== JSON.stringify(localMsgs)) {
                  safeLocalStorageSet('phymathia_msgs_' + sid, nextJson);
                  _emptyBadgeCache.delete(sid);
                  changed = true;
                }
              }
              // 服务端不存在的 session（本地独有），只上传会话元数据（图状态走 /api/kv/graph:<sid>）
              if (!isServerSession && localMsgs.length > 0 && !_tombstonedSids.has(sid)
                && !(localSessions[sid] && localSessions[sid].provisional)) {
                console.log(`[Storage] Uploading local-only session ${sid} to server`);
                try {
                  const sOk = await _postToServer('/api/sessions', localSessions[sid] || { id: sid, title: '未命名画布', sessionId: sid });
                  if (!sOk) uploadFailed = true;
                  else _lastServerSessionIds.add(sid);
                } catch(e) { uploadFailed = true; console.warn('[Storage] Upload local session failed:', e); }
              }
            } catch (e) { console.warn('[Storage] Failed to sync messages for', sid, e); }
          }

          // 清理：本地没有但服务端也没有的（两边都删了的）残留
          for (const sid of localSessionIds) {
            if (!allSessionIds.has(sid) || (!serverSessionIds.includes(sid) && !merged[sid])) {
              localStorage.removeItem('phymathia_msgs_' + sid);
            }
          }

          console.log('[Storage] Merged sessions:', Object.keys(merged).length, '(local:', localSessionIds.length, 'server:', serverSessionIds.length, ')');
        }
        if (knowResp.ok) {
          const kItems = await knowResp.json();
          const localKnowRaw = localStorage.getItem(STORAGE_KEY_KNOWLEDGE);
          let localKnow = localKnowRaw ? JSON.parse(localKnowRaw) : {};
          // 服务端返回 id->item 映射（后端已归一化）；防御性兜底：非对象时视为空
          const serverMap = (kItems && typeof kItems === 'object' && !Array.isArray(kItems)) ? kItems : {};
          // 526：墓碑登记表并入本地已删清单（服务端为真源、同 id 取较大时刻），
          // 已删 id 从本地残留与服务端响应两侧都剔除——兄弟标签页删掉的条目不被
          // 本地残留副本并回来，服务端收敛前的残留也不倒灌。
          const kdelData = (kdelResp && kdelResp.ok) ? await kdelResp.json().catch(() => null) : null;
          const deletedMap = (typeof _knowledgeMergeDeleted === 'function')
            ? _knowledgeMergeDeleted(kdelData && kdelData.deleted) : {};
          for (const id in deletedMap) {
            delete localKnow[id];
            delete serverMap[id];
          }
          // 步骤 09（A-8）：服务端为唯一裁判——服务端 map 即已确认基线覆盖本地已确认区；
          // 本地独有只作为离线草稿入 outbox 交 /api/knowledge/sync 盖章，不再本地并集
          // 硬推回（被拒/非法条目移入未收入草稿箱，绝不复活）
          const absorb = (typeof _kpApplyServerKnowledge === 'function')
            ? _kpApplyServerKnowledge(serverMap, localKnow, deletedMap) : null;
          if (absorb && absorb.changed) {
            changed = true;
            // 526：写盘后内存缓存必须同拍失效——kpKnowledgeCache 里的残留副本会
            // 在下一次 saveKnowledgeItems 按签名比对时被当成本地改动入草稿箱
            if (typeof invalidateKnowledgeCache === 'function') invalidateKnowledgeCache();
          }
          if (absorb && absorb.drafts) {
            try {
              const kOk = await _kpKnowledgeSyncFlush();
              if (!kOk) uploadFailed = true;
            } catch (e) { uploadFailed = true; console.warn('[Storage] Knowledge draft sync failed:', e); }
          }
          _serverKnownKnowledgeEmpty = Object.keys(serverMap).length === 0;
        }
        // 537：公式墓碑登记表并入本地已删清单，已删 id 从本地公式表剔除——
        // 兄弟标签页删掉的公式不再借 loadFormulas「保留本地有而服务端没有的」
        // 离线收藏兜底复活。只清本地（服务端残留由 POST 闸门/自愈收口）；
        // fdelResp 非 ok 时并入本地清单仍执行（同 kdelResp 口径）。
        const fdelData = (fdelResp && fdelResp.ok) ? await fdelResp.json().catch(() => null) : null;
        const fDeletedMap = (typeof _formulaMergeDeleted === 'function')
          ? _formulaMergeDeleted(fdelData && fdelData.deleted) : {};
        if (Object.keys(fDeletedMap).length) {
          const fRaw = localStorage.getItem('phymathia_formulas');
          if (fRaw) {
            try {
              const fMap = JSON.parse(fRaw);
              if (fMap && typeof fMap === 'object' && !Array.isArray(fMap)) {
                let fChanged = false;
                for (const fid in fDeletedMap) {
                  if (fid in fMap) { delete fMap[fid]; fChanged = true; }
                }
                if (fChanged) {
                  safeLocalStorageSet('phymathia_formulas', JSON.stringify(fMap));
                  changed = true;
                  // 内存缓存同拍失效：kpFormulaCache 的残留副本会被收集链按
                  // latex 命中推回（同知识侧 T271 口径）
                  if (typeof invalidateFormulaCache === 'function') invalidateFormulaCache();
                }
              }
            } catch (e) { /* 公式表损坏不拖垮整轮同步 */ }
          }
        }
        if (currResp.ok) {
          const cv = await currResp.json();
          // T78：服务端指针只在本地指针缺席/悬空（指向的画布已不存在）时才收编。
          // 服务端 kv 是全局单值，新建画布后创建链上的异步写入若在途/丢失，这里的
          // 旧值会把下一次刷新拉回旧画布（数据没丢但用户以为刚建的画布没了）；
          // 本地指针有效时代表本标签页的真实活动，不能被旧值倒灌。
          const localCurrent = localStorage.getItem(STORAGE_KEY_CURRENT);
          const localDangling = !localCurrent || (!!mergedSessions && !mergedSessions[localCurrent]);
          if (cv.value && localDangling) {
            safeLocalStorageSet(STORAGE_KEY_CURRENT, cv.value);
          }
        }
        // T348：同步尾部对本机会话缓存做一次 LRU——启动后台同步与 15 秒轮询都覆盖，
        // 清理点刻意只在启动/切会话（退出时机不可靠，见 T348 补充约束②）。
        pruneLocalSessionCaches('sync', mergedSessions);
        const allOk = !uploadFailed
          && !!(sessResp && sessResp.ok)
          && !!(knowResp && knowResp.ok)
          && !!(currResp && currResp.ok)
          && (!delResp || delResp.ok)
          && (!kdelResp || kdelResp.ok)
          && (!fdelResp || fdelResp.ok);
        _lastSyncOk = allOk;
        if (allOk) _hasCompletedInitialSync = true;
        return changed;
      } catch (e) {
        _lastSyncOk = false;
        console.warn('[Storage] Sync failed:', e);
        return false;
      }
    }

    // 可靠地保存到服务端（返回 Promise，可 await）
    async function _postToServer(url, body, opts) {
      if (!(await _checkServer())) return false;
      const frozenAccount = _graphCurrentAccountId();
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Phymathia-Account-Id': frozenAccount },
          body: JSON.stringify(body),
          // 超时兜底（T237）：会话/消息保存是全部本地改动的落盘点，一处挂死
          // 会让后续 save 链静默停在半路（本地改了、服务端没有）
          signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) {
          console.error('[Storage] Server save failed:', url, resp.status);
          return false;
        }
        // T-new（2026-11-19）：消息保存要看服务端「是否真握着这份内容」。
        // stored 走 X-Phy-Stored 响应头（body 形状是冻结契约，不能加字段）。
        // 返回 { ok, data, stored }，调用方按 stored 决定记不记「已推送」签名。
        if (opts && opts.wantJson) {
          let data = null;
          try { data = await resp.json(); } catch (e) { data = null; }
          // 冒烟桩是 {ok,json} 形状、没有 headers：取不到头时按「旧服务端」处理
          const stored = (resp.headers && typeof resp.headers.get === 'function')
            ? resp.headers.get('X-Phy-Stored') : null;
          return { ok: true, data: data, stored: stored };
        }
        return true;
      } catch (e) {
        console.error('[Storage] Server save error:', url, e);
        return false;
      }
    }

    async function _deleteOnServer(url) {
      if (!(await _checkServer())) return false;
      const frozenAccount = _graphCurrentAccountId();
      try {
        // 超时兜底（2026-09-30）：删除链无 signal 时一次挂住的 fetch 会让整条链静默停在半路
        // （服务端已删、本地名单还在）；多选批量删除会把这个问题放大成「整批卡死」。
        const resp = await fetch(url, {
          method: 'DELETE',
          headers: { 'X-Phymathia-Account-Id': frozenAccount },
          signal: AbortSignal.timeout(10000),
        });
        return resp.ok;
      } catch (e) {
        console.error('[Storage] Server delete error:', url, e);
        return false;
      }
    }

    // 保存会话到服务端（upsert 单个会话，不再用 bulk DELETE+INSERT）。
    // 暂定画布闸门：saveSessions 全表循环、_saveSessionMeta、改名后的同步都汇到
    // 这里，一道闸拦住全部元数据上送口（信标与同步上传两处单独拦，不走本函数）
    async function _saveSessionToServer(sid, sessData) {
      if (sessData && sessData.provisional) return;
      return _postToServer('/api/sessions', { ...sessData, id: sid });
    }

    // 保存消息到服务端。T203：成功推送后记录该会话的内容签名——15 秒轮询据此
    // 跳过「与上次成功推送逐字节一致」的重复推送（服务端合并短路是第二道兜底，
    // 整份 chatHistory 的网络传输＋服务端读并才是大头）。签名只在 resp.ok 时
    // 更新：失败的下一拍照常重试。beacon（beforeunload 兜底）不走这里、不拦。
    const _lastPushedMsgsSig = new Map(); // sessionId -> 最近一次成功推送的消息 JSON 串

    // ====== T271 复活防线（客户端半边，服务端墓碑闸门在 session_routes/trash.py） ======
    // _tombstonedSids：服务端「已删会话」登记表的本地镜像（每轮同步刷新；本页
    // 删除成功后即刻补登）。卸载信标与「本地独有上传」对在册 id 静默跳过——
    // 兄弟标签页内存里的旧副本不再把已删画布写回服务端。
    const _tombstonedSids = new Set();
    // 删除进行中标志：15 秒同步让位——同步入口的旧名单快照会把刚删的画布
    // 并集回本地，下一轮再当「本地独有」整条上传（实测复活通道之二）
    let _sessionDeletionBusy = false;
    async function _saveMessagesToServer(sessionId, msgs) {
      const msgsJson = JSON.stringify(msgs || []);
      const res = await _postToServer(`/api/sessions/${sessionId}/messages`,
        { messages: msgs || [] }, { wantJson: true });
      // 2026-11-19：200 不等于已存。服务端 stored=false（空推送/墓碑/服务端还没有
      // 这份内容）时不当成功、也不记「已推送」签名——否则缺口会话的本地副本会被
      // 签名挡住，15 秒同步不再重推，服务端永远缺文件（本机 48/53 就是这么来的）。
      // stored 走 X-Phy-Stored 响应头；没有该头（旧服务端/冒烟桩）时退回「200 即成功」。
      let stored = false;
      if (res === true) stored = true;
      else if (res && typeof res === 'object') {
        if (res.stored === '0') stored = false;
        else stored = true; // '1' 或缺失（旧服务端/桩）：按成功处理
      }
      if (stored) _lastPushedMsgsSig.set(sessionId, msgsJson);
      else _lastPushedMsgsSig.delete(sessionId);
      return stored;
    }

    // 保存当前会话 ID 到服务端
    async function _saveCurrentSessionToServer(id) {
      return _postToServer('/api/kv/phymathia_current_session', { value: id });
    }

    // 定期自动同步（每 15 秒）：推送当前消息 + 全量拉取 + 刷新界面
    // （根治跨标签页/服务端变化时"要刷新才出现"的问题）。
    // 抽成具名函数：冒烟直接调 _periodicSyncTick() 驱动轮询拍（T203）。
    let _periodicSyncInFlight = false;
    async function _periodicSyncTick() {
      if (_periodicSyncInFlight) return;
      _periodicSyncInFlight = true;
      try {
        // T271：删除进行中整拍让位——推送会把当前画布的旧内容写回（若删的就是
        // 它，服务端闸门虽能拦，本地却会白写一轮），拉取的旧快照同理
        if (_sessionDeletionBusy) return;
        // 流式生成期间不推不拉：此时 assistant 消息尚未完整入 history，
        // 推送会把"只有 user 消息"的半截状态写上服务端；拉取刷新则会打断渲染。
        // 2026-10-11：生成中允许切画布之后，这条只该管「这条流正写在眼前这张画布上」——
        // 流还在别的画布上写、人已经在这张上干活时，照推照拉（否则用户在这张画布上
        // 一干几分钟都不同步，跨标签页的改动也看不见）。
        if (isStreaming && _streamingSessionId() === currentSessionId) return;
        // C-1：停前端独立写消息（画布图状态经 /api/kv/graph:<sid> 同步，不再每 15 秒推送 chatHistory）
        // P1 轻量摘要预检：先打 1 次 /api/sync/digest（纯 stat/scandir），仅当无本地待补传
        // 数据、无徽标脏标记且服务端指纹与上次成功同步一致时，跳过 6 路全量拉取。
        let skipFullSync = false;
        let nextDigest = '';
        const curAcct = (typeof ACCOUNT_ID !== 'undefined' && ACCOUNT_ID) ? String(ACCOUNT_ID) : 'default';
        const hasLocalPending = _hasLocalUnsyncedData();
        if (!hasLocalPending && !_badgeDirty) {
          try {
            const dResp = await fetch('/api/sync/digest', { cache: 'no-cache', signal: AbortSignal.timeout(3000) });
            if (dResp && dResp.ok) {
              const dJson = await dResp.json();
              if (dJson && typeof dJson.digest === 'string' && dJson.digest) {
                nextDigest = dJson.digest;
                if (_lastSyncDigest && _lastSyncDigestAccount === curAcct && nextDigest === _lastSyncDigest) {
                  skipFullSync = true;
                }
              }
            }
          } catch (e) { /* 摘要端点不可用时静默回退全量 6 路同步 */ }
        }
        if (skipFullSync) return;
        const synced = await _syncFromServer();
        if (_lastSyncOk) {
          // 仅在全量同步确认成功（且无补传失败）时才记录摘要；若本轮没先取摘要（例如有
          // 本地待上传数据刚收敛完成），也允许下一轮再取新摘要建立稳态基线。
          if (nextDigest) {
            _lastSyncDigest = nextDigest;
            _lastSyncDigestAccount = curAcct;
          } else {
            _lastSyncDigest = '';
          }
        } else {
          // 同步失败/中断时清空缓存摘要，绝不把失败轮次记成已同步
          _lastSyncDigest = '';
        }
        // T204 稳态空转除外：空徽标的服务端口径变化（别的设备只写图、sessions.json
        // 不 bump，changed 仍为 false）也要重画侧栏
        if (synced || _badgeDirty) {
          _badgeDirty = false;
          // T204：_syncFromServer 现按「确有数据变化」返回——稳态每轮到此为止，
          // 不再每 15 秒全量重建侧栏与知识面板
          loadSessions();
          renderSessionList();
          const panel = document.getElementById('knowledgePanel');
          if (panel && panel.classList.contains('active')) {
            if (typeof invalidateKnowledgeCache === 'function') invalidateKnowledgeCache();
            if (typeof renderKnowledgePanel === 'function') renderKnowledgePanel();
            const activeTab = document.querySelector('.kp-tab.active');
            if (activeTab && /** @type {HTMLElement} */ (activeTab).dataset.tab === 'formulas' && typeof loadFormulas === 'function') {
              loadFormulas();
            }
          }
        }
      } catch (e) {
        console.warn('[Storage] Periodic sync failed:', e);
      } finally {
        _periodicSyncInFlight = false;
      }
    }
    let _lastSyncDigest = '';
    let _lastSyncDigestAccount = '';
    let _lastSyncOk = false;
    let _hasCompletedInitialSync = false;
    let _lastServerSessionIds = new Set();
    let _serverKnownKnowledgeEmpty = false;
    // 判断本地是否存在尚未收敛到服务端的数据（有则禁止按服务端摘要跳过 _syncFromServer）
    function _hasLocalUnsyncedData() {
      if (phyIsReadonly()) return false;
      if (!_hasCompletedInitialSync) return true;
      if (_serverMsgGapSids.size > 0) return true;
      try {
        const raw = localStorage.getItem(STORAGE_KEY_SESSIONS);
        if (raw) {
          const localSessions = JSON.parse(raw);
          if (localSessions && typeof localSessions === 'object') {
            for (const sid of Object.keys(localSessions)) {
              if (_lastServerSessionIds.has(sid) || _tombstonedSids.has(sid)) continue;
              if (localSessions[sid] && localSessions[sid].provisional) continue;
              if ((localStorage.getItem('phymathia_msgs_' + sid) || '').length > 2) {
                return true;
              }
            }
          }
        }
      } catch (e) { return true; }
      // 步骤 09（A-8）：知识/公式 outbox 有未盖章草稿 → 不能按服务端摘要跳过同步
      if (_serverKnownKnowledgeEmpty) {
        try {
          const kRaw = localStorage.getItem(STORAGE_KEY_KNOWLEDGE);
          if (kRaw && kRaw.length > 2) {
            const kObj = JSON.parse(kRaw);
            if (kObj && typeof kObj === 'object' && Object.keys(kObj).length > 0) {
              return true;
            }
          }
        } catch (e) { return true; }
      }
      try {
        const kObKey = (typeof STORAGE_KEY_KNOWLEDGE_OUTBOX !== 'undefined') ? STORAGE_KEY_KNOWLEDGE_OUTBOX : 'phymathia_knowledge_outbox';
        const kOb = JSON.parse(localStorage.getItem(kObKey) || '[]');
        if (Array.isArray(kOb) && kOb.length > 0) return true;
      } catch (e) {}
      try {
        const fObKey = (typeof STORAGE_KEY_FORMULAS_OUTBOX !== 'undefined') ? STORAGE_KEY_FORMULAS_OUTBOX : 'phymathia_formulas_outbox';
        const fOb = JSON.parse(localStorage.getItem(fObKey) || '[]');
        if (Array.isArray(fOb) && fOb.length > 0) return true;
      } catch (e) {}
      return false;
    }
    const _graphBroadcast = (typeof BroadcastChannel === 'function')
      ? (() => {
          try {
            const acct = (typeof ACCOUNT_ID !== 'undefined' && ACCOUNT_ID) ? String(ACCOUNT_ID) : 'default';
            return new BroadcastChannel('phymathia_graph_sync_' + acct);
          } catch (e) { return null; }
        })()
      : null;
    function _notifyGraphUpdated(sid) {
      if (!_graphBroadcast || !sid) return;
      try { _graphBroadcast.postMessage({ type: 'graph_updated', sid: String(sid), at: Date.now() }); } catch (e) {}
    }
    if (_graphBroadcast) {
      _graphBroadcast.addEventListener('message', (ev) => {
        const msg = ev && ev.data;
        if (!msg || msg.type !== 'graph_updated' || !msg.sid) return;
        _graphStateMemCache.delete(String(msg.sid));
        _lastSyncDigest = '';
      });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('storage', (ev) => {
        if (!ev || !ev.key) {
          _lastSyncDigest = '';
          return;
        }
        const logicalKey = (typeof stripAccountLsPrefix === 'function')
          ? stripAccountLsPrefix(ev.key)
          : ev.key;
        if (logicalKey && logicalKey.startsWith('phymathia_')) {
          _lastSyncDigest = '';
        }
      });
    }
    let _periodicSyncTimer = null;
    function _schedulePeriodicSync() {
      if (_periodicSyncTimer) { clearTimeout(_periodicSyncTimer); _periodicSyncTimer = null; }
      if (typeof document !== 'undefined' && document.hidden) return;
      _periodicSyncTimer = setTimeout(async () => {
        _periodicSyncTimer = null;
        if (typeof document === 'undefined' || !document.hidden) {
          await _periodicSyncTick();
          _schedulePeriodicSync();
        }
      }, 15000);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          if (_periodicSyncTimer) { clearTimeout(_periodicSyncTimer); _periodicSyncTimer = null; }
        } else {
          _periodicSyncTick().finally(_schedulePeriodicSync);
        }
      });
    }
    _schedulePeriodicSync();

    // 页面关闭前保护
    // 注意：同步 XHR 在 Chrome 88+ 的卸载阶段会被丢弃，改用 sendBeacon
    // （fire-and-forget、不受卸载打断影响）；不可用时退回 fetch keepalive
    window.addEventListener('beforeunload', () => {
      // 画布状态本地写是防抖的（150ms），卸载前同步冲刷——localStorage 同步写在卸载阶段仍有效
      _flushGraphStateLocalSave();
      // 2（2026-10-24 退出结算）：正常关闭只写「干净退出」标记，下次打开时才结算
      // （清理点刻意不放在卸载阶段——崩溃/强杀不触发，退出清＝白清，见 session.js
      // 既有拍板）。标记只读本地存档，不发网络；只读查阅态内部自行跳过。
      if (typeof window.markGraphHistoryCleanExit === 'function') window.markGraphHistoryCleanExit();
      // 只读查阅（P3）：查阅态绝不向服务端回写——此时冲刷的全是对方的会话数据，
      // 且 sendBeacon 不经 fetch 包装、服务端兜底闸门也拦不住，必须在此掐断
      if (phyIsReadonly()) return;
      // 自删账号（2026-10-07 删账号回收站化）：reload 前已置标志——此刻冲刷信封
      // 还带着已删账号的 account_id，服务端墓碑闸门兜底，这里主动掐断不白发 500
      // @ts-ignore
      if (typeof window !== 'undefined' && window.__phyAccountJustDeleted) return;
      // 备份导入/恢复（2026-11-24）：服务端与 localStorage 已写成新版本，内存里
      // 还是导入前的旧副本——卸载冲刷会把逐项选择/以备份为准刚写下的版本盖回去
      // @ts-ignore
      if (typeof window !== 'undefined' && window.__phySkipUnloadFlush) return;
      // ★ 信封必须自带 account_id：sendBeacon 不走 config.js 的 fetch 包装（P2 盲区），
      // 曾把所有账号的卸载冲刷都按缺省落进 default 账号域——妹妹退出时她的会话
      // 元数据会写进「我的」。fetch keepalive 兜底路径手动补同样的参数（包装见已带不重补）。
      const acctQ = '?account_id=' + encodeURIComponent((typeof ACCOUNT_ID !== 'undefined' && ACCOUNT_ID) || 'default');
      const beacon = (url, payload) => {
        try {
          const body = JSON.stringify(payload);
          if (navigator.sendBeacon) {
            navigator.sendBeacon(url + acctQ, new Blob([body], { type: 'application/json' }));
          } else {
            // 超时兜底（T237）：卸载冲刷是最后一道写入，若浏览器无 sendBeacon
            // 退到 fetch keepalive，同样不能无限挂等（keepalive 语义不受 signal 影响）
            fetch(url + acctQ, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true, signal: AbortSignal.timeout(10000) }).catch(() => {});
          }
        } catch (e) { /* best effort */ }
      };
      try {
        // T271：墓碑在册的 id 信标一律跳过——兄弟标签页内存旧副本的卸载回写是
        // 复活通道之一；服务端闸门兜底，这里不发省一次必被拒的请求。
        // 暂定画布同跳：没内容不上名单（信标不走 _saveSessionToServer，须单独拦）
        // C-1：停 beforeunload 消息 beacon（画布图状态已通过 /api/kv/graph:<sid> 持久化，不再回写 /messages）
        // 保存所有会话元数据
        for (const [sid, sdata] of Object.entries(sessions)) {
          if (_tombstonedSids.has(sid) || sdata.provisional) continue;
          beacon('/api/sessions', { ...sdata, id: sid });
        }
        // 保存当前会话 ID
        if (currentSessionId && !_tombstonedSids.has(currentSessionId)) {
          beacon('/api/kv/phymathia_current_session', { value: currentSessionId });
        }
      } catch (e) { /* best effort */ }
    });

    // 加载所有会话元数据
    function loadSessions() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY_SESSIONS);
        if (raw) sessions = JSON.parse(raw);
      } catch(e) { sessions = {}; }
    }
    function saveSessions() {
      safeLocalStorageSet(STORAGE_KEY_SESSIONS, JSON.stringify(sessions));
      // 逐个 upsert 到服务端（不阻塞）
      for (const [sid, sdata] of Object.entries(sessions)) {
        _saveSessionToServer(sid, sdata); // fire-and-forget 但用了单个 upsert
      }
    }

    function _saveSessionMeta(sid) {
      const s = sessions[sid];
      if (!s) return;
      // T78：严格新于全表其余画布——同一毫秒内「切走 A＋切到 B」会让 Date.now() 打平，
      // 恢复逻辑按 updatedAt 取「最近」分不出胜负，活动指针一旦丢失就会落回刚离开的旧画布
      const newestOther = Object.keys(sessions).reduce(
        (m, k) => (k === sid ? m : Math.max(m, sessions[k].updatedAt || 0)), 0);
      s.updatedAt = Math.max(Date.now(), newestOther + 1);
      safeLocalStorageSet(STORAGE_KEY_SESSIONS, JSON.stringify(sessions));
      _saveSessionToServer(sid, s);
    }

    function _maybeAutoTitleSession(sid) {
      const s = sessions[sid];
      if (!s) return;
      if (s.title && !['新对话', '新画布', '未命名对话', '未命名画布'].includes(s.title)) return;
      const firstUser = chatHistory.find(m => m.role === 'user');
      if (firstUser) {
        s.title = firstUser.content.substring(0, 30) + (firstUser.content.length > 30 ? '...' : '');
      }
    }

    function _filterMessagesByGraphState(msgs, state) {
      if (!Array.isArray(msgs) || !msgs.length) return [];
      if (!state || typeof state !== 'object') return msgs;
      const deleted = state.harnessDeleted || {};
      const delTs = state.deletedMessageTimestamps || {};
      const overrides = state.harnessNodeOverrides || {};
      const out = [];
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (!m || typeof m !== 'object') continue;
        const tsStr = m.timestamp != null ? String(m.timestamp) : '';
        if (tsStr && delTs[tsStr]) continue;
        const digits = tsStr.replace(/[^0-9]/g, '');
        const nid = digits ? ((m.role === 'user' ? 'q-' : 'a-') + digits) : '';
        if (nid && deleted[nid]) continue;
        const ov = nid ? overrides[nid] : null;
        if (ov && ov.content != null) out.push({ ...m, content: String(ov.content) });
        else out.push(m);
      }
      return out;
    }

    // 加载当前会话的消息（C-1：本地缓存先过图状态墓碑过滤，缺失/清空时直接从图状态投影）
    function loadSessionMessages(sessionId) {
      const state = typeof getGraphState === 'function' ? getGraphState(sessionId) : null;
      try {
        const raw = localStorage.getItem('phymathia_msgs_' + sessionId);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && parsed.length > 0) {
            return _filterMessagesByGraphState(parsed, state);
          }
        }
      } catch(e) {}
      if (state && typeof projectGraphStateToMessages === 'function') {
        const projected = projectGraphStateToMessages(state);
        if (projected.length > 0) return projected;
      }
      return [];
    }
    async function saveSessionMessages(sessionId, msgs) {
      // C-1：只刷新本机快速缓存与会话有内容标记，不再独立 POST /api/sessions/<sid>/messages；
      // 权威持久化统一走画布图状态（/api/kv/graph:<sid>）。
      safeLocalStorageSet('phymathia_msgs_' + sessionId, JSON.stringify(msgs || []));
      if (Array.isArray(msgs) && msgs.length > 0) _markSessionContented(sessionId);
      _emptyBadgeCache.delete(sessionId);
      return true;
    }

    // ====== 探索网 UI 状态 ======
    // 内存缓存层：拖拽/缩放每帧都会 getGraphState（旧实现每次全量 JSON.parse），
    // saveGraphState 每次交互都 stringify + 同步写 localStorage（滚轮一格一次）。
    // 现在读走缓存（浅拷贝返回，语义与旧实现一致），写只更新缓存并防抖落盘。
    // 直接绕过缓存写这个键的地方（服务端合并、备份导入）必须同步/失效缓存。
    const _graphStateMemCache = new Map(); // sid -> 标准化 state 对象
    let _graphLocalSaveTimer = null;
    let _graphLocalSavePending = null;     // { sid, snap }

    function _normalizeGraphState(parsed) {
      const p = parsed || {};
      return {
        collapsed: p.collapsed || {},
        hidden: p.hidden || {},
        positions: p.positions || {},
        // 列归属与自由标记是持久事实（2026-11-20 用户拍板）：刷新/切设备/.pmu 往返
        // 都必须带回来，否则列系统只活在当前页面的内存里。
        layerOf: p.layerOf || {},
        freeNodes: p.freeNodes || {},
        pinned: p.pinned || {},
        sizes: p.sizes || {},
        pan: p.pan || { x: 80, y: 80 },
        zoom: typeof p.zoom === 'number' ? p.zoom : 0.9,
        focus: p.focus || null,
        layoutVersion: p.layoutVersion || 1,
        connections: Object.prototype.hasOwnProperty.call(p, 'connections') ? p.connections : null,
        removedEdges: p.removedEdges || [],
        portCounts: p.portCounts || {},
        inputPortCounts: p.inputPortCounts || {},
        groups: Array.isArray(p.groups) ? p.groups : [],
        customNodes: Array.isArray(p.customNodes) ? p.customNodes : [],
        harnessDeleted: p.harnessDeleted || {},
        deletedMessageTimestamps: (p.deletedMessageTimestamps && typeof p.deletedMessageTimestamps === 'object') ? p.deletedMessageTimestamps : {},
        harnessNodeOverrides: p.harnessNodeOverrides || {},
        harnessCheckpoint: p.harnessCheckpoint || null,
        expandedAnswers: p.expandedAnswers || {},
        // T360：节点内容签名表（含 {d:时间戳} 删除墓碑）——跨设备合并的判据，随状态落盘
        nodeSigs: (p.nodeSigs && typeof p.nodeSigs === 'object') ? p.nodeSigs : {},
        updatedAt: p.updatedAt || 0,
      };
    }

    function _invalidateGraphStateCache(sid) {
      if (sid) _graphStateMemCache.delete(sid);
      else _graphStateMemCache.clear();
    }

    // T52：清扫历史坏键——曾有用调用点把对象当 sessionId 拼进键名，留下
    // '…[object Object]' 垃圾键（本地 graph_ 前缀与 kv_store 服务端各有同源一条，
    // 服务端那份已随手清）。启动时全库扫一次，见即删。
    (function _sweepCorruptedKeys() {
      try {
        const bad = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.indexOf('[object Object]') !== -1) bad.push(k);
        }
        for (const k of bad) {
          console.warn('[Storage] 移除坏键（对象误拼进键名）:', k);
          localStorage.removeItem(k);
        }
      } catch (e) { /* 存储不可用：清扫只是兜底，不阻断 */ }
    })();

    // T52：sessionId 被传成对象的调用点守卫——对象拼进键名会产生
    // 'phymathia_graph_[object Object]' 与服务端 'graph:[object Object]' 坏键。
    // 守卫拦下并 warn（开发期控制台可查调用栈），不再写坏键。
    function _isBadGraphSid(sid) {
      if (sid && typeof sid === 'object') {
        console.warn('[GraphState] sessionId 传成了对象（调用点参数错位？）：', sid);
        return true;
      }
      return false;
    }

    function getGraphState(sessionId) {
      const sid = sessionId || currentSessionId || '';
      if (_isBadGraphSid(sid)) return { ..._normalizeGraphState(null) };
      let state = _graphStateMemCache.get(sid);
      if (!state) {
        let parsed = null;
        try {
          const raw = localStorage.getItem('phymathia_graph_' + sid);
          if (raw) parsed = JSON.parse(raw);
        } catch (e) {}
        state = _normalizeGraphState(parsed);
        _graphStateMemCache.set(sid, state);
      }
      return { ...state };
    }

    let _graphStateSyncTimer = null;
    let _graphStatePendingSave = null;

    // ===== T360：画布图状态跨设备合并（2026-10-17）=====
    // 旧口径：整图 updatedAt 定胜负，此后任意一次保存（连纯平移/缩放）都把整份 state
    // 全量 POST 覆写服务端——旧设备或长开的旧标签页一次触碰，就把另一台设备刚生成的
    // 节点内容整图抹掉。新口径：保存随包带 base_node_sigs＝「我上次同步时服务端那一版
    // 各节点的内容签名」。服务端拿它与自己的现值比对：一致＝快路径整份照存；不一致＝
    // 按节点三方合并，只有本设备这一侧真改过的节点才服从本次保存，对端改过的留下来。
    // 签名只覆盖内容字段：坐标/尺寸/折叠是纯视图字段（同 harness.js 的画布指纹口径），
    // 拖一下节点、挪一下画布都不该让这个节点看起来「被改过」。
    const GRAPH_NODE_SIG_VIEW_KEYS = ['x', 'y', 'w', 'h', 'minimized', 'hidden', 'pinned', 'z'];
    // 删除墓碑（签名表里的 { d: 时间戳 }）：本设备删掉的节点 id 留在表里，挡对端把它
    // 复活。30 天够跨设备迁移用，过期即回收——不然签名表只涨不消。
    const GRAPH_NODE_TOMBSTONE_TTL_MS = 30 * 24 * 3600 * 1000;
    function _graphSigHash(text) {
      let hash = 2166136261;
      const source = String(text || '');
      for (let i = 0; i < source.length; i++) {
        hash ^= source.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return (hash >>> 0).toString(16);
    }

    function _graphNodeSig(node) {
      if (!node || typeof node !== 'object') return '';
      const parts = [];
      // 键排序保证同一颗节点在任何设备/任何写入顺序下算出同一个签名
      const keys = Object.keys(node).sort();
      for (const key of keys) {
        if (GRAPH_NODE_SIG_VIEW_KEYS.indexOf(key) !== -1) continue;
        let value;
        try { value = JSON.stringify(node[key]); } catch (e) { value = ''; }
        parts.push(key + ':' + (value === undefined ? '' : value));
      }
      return _graphSigHash(parts.join('|'));
    }

    function _isGraphNodeTombstone(entry) {
      return !!entry && typeof entry === 'object' && Number.isFinite(Number(entry.d));
    }

    // 返回候选 next_node_sigs 与本次发送用的 base_node_sigs；只有服务端确认保存成功后
    // 才推进 state.nodeSigs（L5-01：避免 503/断网失败时误推进基线导致下次保存静默回滚）。
    function _graphSyncMergePayload(sid, state) {
      const prev = (state && state.nodeSigs && typeof state.nodeSigs === 'object') ? state.nodeSigs : {};
      const nodes = Array.isArray(state.customNodes) ? state.customNodes : [];
      const sigs = {};
      for (const node of nodes) {
        if (!node || node.id == null) continue;
        sigs[String(node.id)] = _graphNodeSig(node);
      }
      const now = Date.now();
      for (const id of Object.keys(prev)) {
        if (Object.prototype.hasOwnProperty.call(sigs, id)) continue;
        const entry = prev[id];
        if (_isGraphNodeTombstone(entry)) {
          const at = Number(entry.d);
          if (now - at <= GRAPH_NODE_TOMBSTONE_TTL_MS) sigs[id] = { d: at };  // 未过期：继续挡复活
          continue;
        }
        // 上次同步时还在、现在没了＝本设备删了它（记住，别让对端把它加回来）
        sigs[id] = { d: now };
      }
      return { base_node_sigs: prev, next_node_sigs: sigs };
    }

    let _graphStateRetryTimer = null;
    let _graphStateRetryCount = 0;
    function _scheduleGraphStateRetry(sid, state, accountId) {
      // 只读查阅态不发图保存、不重试、不弹「保存失败」骚扰（账号空间只读）
      if (phyIsReadonly()) return;
      if (_isBadGraphSid(sid) || _graphStateRetryCount >= 3) return;
      _graphStateRetryCount += 1;
      const delay = Math.min(30000, 5000 * _graphStateRetryCount);
      const frozenAccount = accountId || _graphCurrentAccountId();
      clearTimeout(_graphStateRetryTimer);
      _graphStateRetryTimer = setTimeout(() => {
        _graphStateRetryTimer = null;
        if (_graphStatePendingSave && _graphStatePendingSave.sid === sid) return;
        _postGraphState(sid, state, frozenAccount);
      }, delay);
    }

    const _GRAPH_SYNC_LABELS = {
      saved: '已保存',
      syncing: '同步中',
      offline: '离线草稿',
      error: '保存失败',
    };
    let _graphSyncStatus = 'saved';
    function _setGraphSyncStatus(status, detail) {
      const next = Object.prototype.hasOwnProperty.call(_GRAPH_SYNC_LABELS, status) ? status : 'saved';
      _graphSyncStatus = next;
      const label = _GRAPH_SYNC_LABELS[next];
      try {
        if (typeof document === 'undefined' || !document.getElementById) return;
        let el = document.getElementById('graphSyncStatusBadge');
        if (!el && document.body && document.createElement) {
          el = document.createElement('div');
          el.id = 'graphSyncStatusBadge';
          el.className = 'graph-sync-status-badge';
          el.setAttribute('aria-live', 'polite');
          el.style.cssText = 'position:fixed;right:12px;bottom:10px;z-index:900;font-size:11px;padding:3px 8px;border-radius:999px;background:rgba(15,23,42,0.72);color:#e2e8f0;pointer-events:none;opacity:0.85;backdrop-filter:blur(6px);transition:opacity .2s;';
          document.body.appendChild(el);
        }
        if (el) {
          el.textContent = label;
          el.dataset.syncState = next;
          el.title = detail ? (label + '：' + String(detail)) : label;
        }
      } catch (e) {}
    }
    if (typeof window !== 'undefined') /** @type {any} */ (window).getGraphSyncStatus = () => _graphSyncStatus;

    function _mergeGraphStatesForHydration(local, server) {
      const loc = _normalizeGraphState(local);
      const srv = _normalizeGraphState(server);
      const locNodes = Array.isArray(loc.customNodes) ? loc.customNodes : [];
      const srvNodes = Array.isArray(srv.customNodes) ? srv.customNodes : [];
      if (!loc.updatedAt && !locNodes.length) {
        return { state: srv, changedFromServer: false };
      }
      const srvNewer = !loc.updatedAt || (srv.updatedAt || 0) >= (loc.updatedAt || 0);
      const base = srvNewer ? { ...loc, ...srv } : { ...srv, ...loc };
      const locSigs = (loc.nodeSigs && typeof loc.nodeSigs === 'object') ? loc.nodeSigs : {};
      const srvSigs = (srv.nodeSigs && typeof srv.nodeSigs === 'object') ? srv.nodeSigs : {};
      const locById = new Map();
      const srvById = new Map();
      for (const n of locNodes) if (n && n.id != null) locById.set(String(n.id), n);
      for (const n of srvNodes) if (n && n.id != null) srvById.set(String(n.id), n);
      const allIds = new Set([...srvById.keys(), ...locById.keys()]);
      const outNodes = [];
      const outSigs = {};
      let changedFromServer = !srvNewer && (loc.updatedAt || 0) > (srv.updatedAt || 0);
      for (const id of allIds) {
        const lNode = locById.get(id);
        const sNode = srvById.get(id);
        const lSig = locSigs[id];
        const sSig = srvSigs[id];
        if (lNode && !sNode) {
          if (_isGraphNodeTombstone(sSig)) continue;
          outNodes.push(lNode);
          if (lSig !== undefined) outSigs[id] = lSig;
          changedFromServer = true;
          continue;
        }
        if (sNode && !lNode) {
          if (_isGraphNodeTombstone(lSig)) { changedFromServer = true; continue; }
          outNodes.push(sNode);
          if (sSig !== undefined) outSigs[id] = sSig;
          continue;
        }
        if (!lNode || !sNode) continue;
        const lText = String(lNode.content || '').trim();
        const sText = String(sNode.content || '').trim();
        let pickLocal = false;
        if (lText && !sText) pickLocal = true;
        else if (!lText && sText) pickLocal = false;
        else if (Boolean(lNode.humanDone) && !Boolean(sNode.humanDone)) pickLocal = true;
        else if (!Boolean(lNode.humanDone) && Boolean(sNode.humanDone)) pickLocal = false;
        else {
          const lAt = Number(lNode.generatedAt) || 0;
          const sAt = Number(sNode.generatedAt) || 0;
          if (lAt !== sAt) pickLocal = lAt > sAt;
          else pickLocal = !srvNewer;
        }
        if (pickLocal) {
          outNodes.push(lNode);
          if (lSig !== undefined) outSigs[id] = lSig;
          if (_graphNodeSig(lNode) !== _graphNodeSig(sNode)) changedFromServer = true;
        } else {
          outNodes.push(sNode);
          if (sSig !== undefined) outSigs[id] = sSig;
        }
      }
      for (const sigs of [srvSigs, locSigs]) {
        for (const id of Object.keys(sigs)) {
          if (Object.prototype.hasOwnProperty.call(outSigs, id)) continue;
          if (_isGraphNodeTombstone(sigs[id])) outSigs[id] = sigs[id];
        }
      }
      const merged = _normalizeGraphState({
        ...base,
        customNodes: outNodes,
        nodeSigs: outSigs,
        updatedAt: Math.max(Number(loc.updatedAt) || 0, Number(srv.updatedAt) || 0),
      });
      return { state: merged, changedFromServer };

    }

    const _graphLastReceiptBySid = new Map();
    async function _postGraphState(sid, state, accountId) {
      // 只读查阅态：画布保存本就不允许，直接跳过，避免后端 403 触发「保存失败」弹窗＋重试循环
      if (phyIsReadonly()) return false;
      if (_isBadGraphSid(sid)) return false;
      // L5-04：发图保存前先查本地墓碑集合，避免已删画布被迟到保存写回
      if (_tombstonedSids.has(sid)) return false;
      const frozenAccount = accountId || _graphCurrentAccountId();
      let merge = null;
      try { merge = _graphSyncMergePayload(sid, state); } catch (e) { merge = null; }
      if (typeof __pm570Log === 'function') __pm570Log('post', { sid: String(sid).slice(0, 12), merged: !!merge, baseN: merge && merge.base_node_sigs ? Object.keys(merge.base_node_sigs).length : -1, n: __pm570Fp(state.customNodes) });
      _setGraphSyncStatus('syncing');
      try {
        const buildBody = (st, m) => {
          const val = m ? { ...st, nodeSigs: m.next_node_sigs } : st;
          return JSON.stringify(m
            ? { value: val, protocol: 2, graph_merge: { base_node_sigs: m.base_node_sigs, protocol: 2 } }
            : { value: val, protocol: 2 });
        };
        let resp = null;
        let degraded413 = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          resp = await fetch('/api/kv/' + encodeURIComponent('graph:' + sid), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Phymathia-Account-Id': frozenAccount },
            body: buildBody(state, merge),
            // 超时兜底（T83）：挂死的保存会卡住切会话时的 _flushGraphStateServerSave
            signal: AbortSignal.timeout(10000),
          });
          if (resp.status === 413 && attempt === 0 && typeof window._degradeGraphStateFor413 === 'function') {
            let changed = false;
            try { changed = !!window._degradeGraphStateFor413(state); } catch (e) { changed = false; }
            if (changed) {
              degraded413 = true;
              try { merge = _graphSyncMergePayload(sid, state); } catch (e) { merge = null; }
              if (typeof __pm570Log === 'function') __pm570Log('post-413-degrade', { sid: String(sid).slice(0, 12), n: __pm570Fp(state.customNodes) });
              continue;
            }
          }
          break;
        }
        if (!resp || !resp.ok) {
          const status = resp ? resp.status : 0;
          console.warn('[GraphState] Failed to save server state: HTTP', status);
          _setGraphSyncStatus('error', 'HTTP ' + status);
          if (typeof showToast === 'function') {
            if (degraded413) showToast('画布体积超过服务端上限，自动精简历史消息后仍保存失败，请减少画布大节点', typeof TOAST_MS_LONG !== 'undefined' ? TOAST_MS_LONG : 4000);
            else if (status === 413) showToast('画布内容过大，保存失败（新消息已保留在本机，可精简旧消息或大节点）', typeof TOAST_MS_LONG !== 'undefined' ? TOAST_MS_LONG : 4000);
            else showToast('画布保存失败（HTTP ' + status + '），改动已保留待重试', typeof TOAST_MS_LONG !== 'undefined' ? TOAST_MS_LONG : 4000);
          }
          if (status !== 413) _scheduleGraphStateRetry(sid, state, frozenAccount);
          return false;
        }
        let ack = null;
        try { ack = await resp.json(); } catch (e) { ack = null; }
        if (!ack || ack.ok === false) {
          console.warn('[GraphState] Server rejected graph save ack:', ack);
          _setGraphSyncStatus('error', '未获确认');
          if (typeof showToast === 'function') showToast('画布保存未获服务端确认，改动已保留待重试', typeof TOAST_MS_LONG !== 'undefined' ? TOAST_MS_LONG : 4000);
          _scheduleGraphStateRetry(sid, state, frozenAccount);
          return false;
        }
        try { _graphLastReceiptBySid.set(sid, (ack && ack.graph_receipt && typeof ack.graph_receipt === 'object') ? ack.graph_receipt : ack); } catch (e) {}
        if (ack.tombstoned || (ack.graph_receipt && ack.graph_receipt.tombstoned)) {
          _tombstonedSids.add(sid);
          _setGraphSyncStatus('saved', '画布已删除');
          return true;
        }
        if (merge) {
          // L5-01 + T360 修复：只推进到本端实际持有的 next_node_sigs，绝不把服务端合并后的
          // ack.nodeSigs 盲目盖到本地未合并的内容上（否则下次保存会命中快路径抹掉对端新内容）。
          state.nodeSigs = merge.next_node_sigs;
          const cached = _graphStateMemCache.get(sid);
          if (cached && cached.updatedAt === state.updatedAt) {
            cached.nodeSigs = merge.next_node_sigs;
          }
          try {
            const rawKey = 'phymathia_graph_' + sid;
            const raw = localStorage.getItem(rawKey);
            if (raw) {
              const parsed = JSON.parse(raw);
              if (parsed && parsed.updatedAt === state.updatedAt) {
                parsed.nodeSigs = merge.next_node_sigs;
                safeLocalStorageSet(rawKey, JSON.stringify(parsed));
              }
            }
          } catch (e) {}
        }
        _graphStateRetryCount = 0;
        clearTimeout(_graphStateRetryTimer);
        _graphStateRetryTimer = null;
        _setGraphSyncStatus('saved');
        if (degraded413) {
          if (typeof showToast === 'function') showToast('画布内容超过容量上限，已精简较早消息后保存（最新消息保留）', typeof TOAST_MS_LONG !== 'undefined' ? TOAST_MS_LONG : 4000);
          safeLocalStorageSet('phymathia_graph_' + sid, JSON.stringify(state));
        }
        _notifyGraphUpdated(sid);
        return true;
      } catch (err) {
        console.warn('[GraphState] Failed to save server state:', err);
        _setGraphSyncStatus('offline', err && err.message ? err.message : '');
        if (typeof showToast === 'function') showToast('画布保存失败（网络异常），改动已保留待重试', typeof TOAST_MS_LONG !== 'undefined' ? TOAST_MS_LONG : 4000);
        _scheduleGraphStateRetry(sid, state, frozenAccount);
        return false;
      }
    }

    // T359：水合结算中断生成（草稿入账/旧版兜回）。清洗助手在 graph.js（typeof 守卫：
    // 它是启动清扫的同一份口径），本地赢、服务端赢两条路都要过——两边都可能是上次
    // 关页时留下的「生成中」残留。484：带 genTaskId 的残留暂缓结算（第三参），
    // 等收编器探活服务端任务后再定去向。
    function _healHydratedGraphState(state, sid) {
      if (!state || typeof _sanitizeStaleBusyCustomNodes !== 'function') return state;
      const fixed = _sanitizeStaleBusyCustomNodes(state.customNodes, sid || '', true);
      if (fixed === state.customNodes) return state;
      return _normalizeGraphState({ ...state, customNodes: fixed });
    }

    async function _loadGraphStateFromServer(sessionId) {
      const sid = sessionId || currentSessionId || '';
      if (_isBadGraphSid(sid)) return;
      if (!sid) return;
      _setGraphSyncStatus('syncing');
      try {
        // 超时兜底（T237）：切画布时的服务端图状态拉取，与 _postGraphState 同款
        const resp = await fetch('/api/kv/' + encodeURIComponent('graph:' + sid), {
          signal: AbortSignal.timeout(10000),
        });
        if (!resp.ok) {
          _setGraphSyncStatus('error', 'HTTP ' + resp.status);
          return;
        }
        const data = await resp.json();
        const serverState = data.value;
        if (!serverState || typeof serverState !== 'object') {
          _setGraphSyncStatus('saved');
          return;
        }
        const local = getGraphState(sid);
        // L5-03：水合走节点级合并，不再按 updatedAt 整图覆盖离线本地改动
        const mergedRes = _mergeGraphStatesForHydration(local, serverState);
        const effective = mergedRes.state;
        const healed = _healHydratedGraphState(effective, sid);
        const needPush = mergedRes.changedFromServer || healed !== effective;
        if (typeof __pm570Log === 'function') __pm570Log('pull', { sid: String(sid).slice(0, 12), useServer: !mergedRes.changedFromServer, locUpd: local.updatedAt || 0, srvUpd: serverState.updatedAt || 0, n: __pm570Fp(serverState.customNodes) });
        _graphStateMemCache.set(sid, healed);
        safeLocalStorageSet('phymathia_graph_' + sid, JSON.stringify(healed));
        _emptyBadgeCache.delete(sid);
        if (needPush) {
          _scheduleGraphStateServerSave(sid, healed);
        } else {
          _setGraphSyncStatus('saved');
        }
      } catch (err) {
        console.warn('[GraphState] Failed to load server state:', err);
        _setGraphSyncStatus('offline', err && err.message ? err.message : '');
      } finally {
        // 484（2026-11-19）：水合收口后收编本会话的暂缓中断生成——探活服务端任务，
        // 活着就重接流，不在了才按旧口径结算。无登记时零开销直通。
        if (typeof _maybeReattachPendingGenerations === 'function') {
          try { _maybeReattachPendingGenerations(sid); } catch (e) { /* 兜底不阻断 */ }
        }
      }
    }

    function _scheduleGraphStateServerSave(sid, state) {
      // 570（2026-11-23 插桩定罪后修复）：单槽待存被**跨会话**顶替时，被顶掉的那发
      // 不许凭空消失——结算链同 tick 连发两枪（任务副本合回世界画布＋当前画布保存），
      // 第二枪把第一枪顶掉，世界画布的结算推送就永远发不出去（复现 S4：math 收尾被
      // 当前画布保存顶掉，世界 KV 冻结在 busy=true、「无新推送」）。跨会话顶替先把旧
      // pending 立刻发出（fire-and-forget，_postGraphState 自带 10s 超时与吞错）；
      // 同会话顶替照旧合并防抖，节奏不变。
      const frozenAccount = _graphCurrentAccountId();
      const prev = _graphStatePendingSave;
      if (prev && prev.sid !== sid) {
        _graphStatePendingSave = null;
        clearTimeout(_graphStateSyncTimer);
        _postGraphState(prev.sid, prev.state, prev.accountId);
      }
      if (typeof __pm570Log === 'function') __pm570Log('sched', { sid: String(sid).slice(0, 12), clobbers: prev && prev.sid !== sid ? String(prev.sid).slice(0, 12) : '' });
      _graphStatePendingSave = { sid, state, accountId: frozenAccount };
      clearTimeout(_graphStateSyncTimer);
      _graphStateSyncTimer = setTimeout(async () => {
        const pending = _graphStatePendingSave;
        _graphStatePendingSave = null;
        if (typeof __pm570Log === 'function') __pm570Log('sched-fire', { sid: pending ? String(pending.sid).slice(0, 12) : '', has: !!pending });
        if (pending) await _postGraphState(pending.sid, pending.state, pending.accountId);
      }, 400);
    }

    // L5-02 生成前先落图屏障：立即把当前画布图经 protocol:2 合并通道推到本机后端并等确认；
    // 503/超时/未确认一律 ok=false（调用方必须中止生成，不发模型请求）。
    async function flushGraphStateForGeneration(sessionId) {
      const sid = sessionId || currentSessionId || '';
      if (phyIsReadonly()) return { ok: false, reason: 'readonly' };
      if (!sid || _isBadGraphSid(sid) || _tombstonedSids.has(sid)) return { ok: false, reason: 'invalid_sid' };
      clearTimeout(_graphStateSyncTimer);
      _graphStateSyncTimer = null;
      const pending = _graphStatePendingSave;
      _graphStatePendingSave = null;
      if (pending && pending.sid && pending.sid !== sid) {
        await _postGraphState(pending.sid, pending.state, pending.accountId);
      }
      _graphLastReceiptBySid.delete(sid);
      const state = getGraphState(sid);
      const ok = await _postGraphState(sid, state, _graphCurrentAccountId());
      const receipt = _graphLastReceiptBySid.get(sid) || null;
      if (receipt && receipt.tombstoned) return { ok: false, reason: 'tombstoned', receipt };
      return { ok: !!ok, receipt };
    }

    async function _flushGraphStateServerSave() {
      clearTimeout(_graphStateSyncTimer);
      _graphStateSyncTimer = null;
      const pending = _graphStatePendingSave;
      _graphStatePendingSave = null;
      if (pending) await _postGraphState(pending.sid, pending.state, pending.accountId);
    }

    // 本地落盘：默认同步写——回归脚本与备份导出会在 save 后立即直接读 localStorage，
    // 这是既有可观察契约。只有高频调用方（滚轮缩放）显式传 deferLocalWrite 走防抖，
    // 防抖中的写可用 flushGraphStateLocalSave 冲刷。
    function _flushGraphStateLocalSave() {
      clearTimeout(_graphLocalSaveTimer);
      _graphLocalSaveTimer = null;
      const pending = _graphLocalSavePending;
      _graphLocalSavePending = null;
      if (!pending) return;
      // 配额满/隐私模式由 safeLocalStorageSet 兜底（24h 提示一次），缓存仍在，下次 save 重试
      safeLocalStorageSet('phymathia_graph_' + pending.sid, JSON.stringify(pending.snap));
    }

    function saveGraphState(sessionId, state, opts) {
      const sid = sessionId || currentSessionId || '';
      if (_isBadGraphSid(sid)) return;
      if (!sid) return;
      const snap = { ...state, updatedAt: Date.now() };
      if (typeof __pm570Log === 'function') {
        const st = (new Error().stack || '').split('\n');
        __pm570Log('save', { sid: String(sid).slice(0, 12), at: String(st[2] || '').trim().slice(0, 80), n: __pm570Fp(snap.customNodes) });
      }
      _graphStateMemCache.set(sid, snap);
      _scheduleGraphStateServerSave(sid, snap);
      // 工作流/自绘节点落地＝有内容：暂定画布摘帽。消息派生内容不走这里（它有
      // 消息，saveSessionMessages 已摘）；只有自绘结构能先于消息出现
      if ((Array.isArray(snap.customNodes) && snap.customNodes.length)
        || (Array.isArray(snap.connections) && snap.connections.length)) _markSessionContented(sid);
      _emptyBadgeCache.delete(sid);
      if (opts && opts.deferLocalWrite) {
        _graphLocalSavePending = { sid, snap };
        if (!_graphLocalSaveTimer) {
          _graphLocalSaveTimer = setTimeout(_flushGraphStateLocalSave, 150);
        }
        return;
      }
      if (_graphLocalSavePending && _graphLocalSavePending.sid === sid) {
        clearTimeout(_graphLocalSaveTimer);
        _graphLocalSaveTimer = null;
        _graphLocalSavePending = null;
      }
      // 本地写失败不阻断：safeLocalStorageSet 已吞异常并择机提示，服务端同步照常
      safeLocalStorageSet('phymathia_graph_' + sid, JSON.stringify(snap));
    }

    async function _deleteGraphStateOnServer(sid) {
      if (_isBadGraphSid(sid)) return;
      if (!sid) return;
      if (sid === currentSessionId) clearTimeout(_graphStateSyncTimer);
      _graphStatePendingSave = null;
      // 会话删除/清空：撤销待落盘的本地写，防止防抖定时器把已删除的键写回去
      if (_graphLocalSavePending && _graphLocalSavePending.sid === sid) _graphLocalSavePending = null;
      clearTimeout(_graphLocalSaveTimer);
      _graphLocalSaveTimer = null;
      _graphStateMemCache.delete(sid);
      try {
        // 超时兜底（T83）：与 _deleteOnServer 同款——挂死的删除让单条删除链
        // 静默停在半路（服务端图状态已删、后续知识/公式清理还没跑）
        const resp = await fetch('/api/kv/' + encodeURIComponent('graph:' + sid), {
          method: 'DELETE',
          signal: AbortSignal.timeout(10000),
        });
        if (!resp.ok) console.warn('[GraphState] Server delete failed:', resp.status);
      } catch (err) {
        console.warn('[GraphState] Failed to delete server state:', err);
      }
    }

    function setModuleVisibility(messageId, moduleKey, type, visible) {
      if (!messageId || !moduleKey) return;
      const state = getGraphState();
      const bucket = type === 'hidden' ? state.hidden : state.collapsed;
      const key = String(messageId) + ':' + String(moduleKey);
      if (visible) delete bucket[key];
      else bucket[key] = true;
      saveGraphState(currentSessionId, state);
    }

    window.getGraphState = getGraphState;
    window.saveGraphState = saveGraphState;
    /** @type {any} */ (window).flushGraphStateServerSave = _flushGraphStateServerSave;
    /** @type {any} */ (window).flushGraphStateForGeneration = flushGraphStateForGeneration;
    /** @type {any} */ (window).flushGraphStateLocalSave = _flushGraphStateLocalSave;
    // T360：把一份（不经 saveGraphState 队列的）图状态立刻按合并口径推给服务端。
    // 现存唯一调用方是 graph.js 的启动清扫（它要逐会话回写、不能共用单条待存队列），
    // 直连 fetch 会拿整份本地状态盖掉另一台设备的内容——正是 T360 要堵的那条路。
    /** @type {any} */ (window).postGraphStateMerged = (sid, state) => _postGraphState(sid || '', state);
    window.setModuleVisibility = setModuleVisibility;
