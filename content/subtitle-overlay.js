(function (globalScope) {
  'use strict';

  const { TARGET_LANGUAGES } = globalScope.BiliQwenConfig;

  function formatTimeShort(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, '0')}`;
  }

  class BiliSubtitleOverlay {
    constructor(callbacks) {
      this.callbacks = callbacks || {};
      this.hostEl = null;
      this.subContainer = null;
      this.subBox = null;
      this.transEl = null;
      this.origEl = null;

      this.widgetRoot = null;
      this.pillBtn = null;
      this.pillDot = null;
      this.pillText = null;
      this.panelEl = null;
      this.statusEl = null;
      this.officialHintEl = null;
      this.primaryBtn = null;
      this.slicesInfoEl = null;
      this.slicesBarEl = null;
      this.langSelect = null;
      this.modeSelect = null;
      this.dmCheckbox = null;
      this.dmModeSelect = null;
      this.dmSlicesWrap = null;
      this.dmSlicesInfoEl = null;
      this.dmSlicesBarEl = null;
      this.dmStatusLineEl = null;
      this.billingFootEl = null;

      this.settings = null;
      this.lastBilling = null;
      this.isOpen = false;
      this.isDragging = false;
      this.dragStartY = 0;
      this.dragStartBottom = 8;
      this.lastCueKey = '';
    }

    findPlayerContainer() {
      return (
        document.querySelector('#bilibili-player .bpx-player-video-area') ||
        document.querySelector('#bilibili-player .bpx-player-video-wrap') ||
        document.querySelector('#bilibili-player') ||
        document.querySelector('.bpx-player-video-area') ||
        document.querySelector('.bpx-player-video-wrap')
      );
    }

    mount(settings) {
      this.settings = settings;
      const container = this.findPlayerContainer();
      if (!container) return false;

      if (this.hostEl === container && this.subContainer && container.contains(this.subContainer)) {
        this.applySettings(settings);
        return true;
      }

      this.unmount();
      this.hostEl = container;

      // Ensure positioning context
      const computedPos = window.getComputedStyle(container).position;
      if (computedPos === 'static') {
        container.style.position = 'relative';
      }

      // 1. Subtitle overlay
      this.subContainer = document.createElement('div');
      this.subContainer.className = 'bq-subtitle-container bq-empty';

      this.subBox = document.createElement('div');
      this.subBox.className = 'bq-subtitle-box';

      this.transEl = document.createElement('div');
      this.transEl.className = 'bq-line-trans';

      this.origEl = document.createElement('div');
      this.origEl.className = 'bq-line-orig';

      this.subBox.appendChild(this.transEl);
      this.subBox.appendChild(this.origEl);
      this.subContainer.appendChild(this.subBox);
      this.attachDragEvents();

      // 2. Floating control widget
      this.widgetRoot = document.createElement('div');
      this.widgetRoot.className = 'bq-widget-root';
      // Prevent click-through to Bilibili video play/pause
      this.widgetRoot.addEventListener('click', (e) => e.stopPropagation());
      this.widgetRoot.addEventListener('dblclick', (e) => e.stopPropagation());
      this.widgetRoot.addEventListener('mousedown', (e) => e.stopPropagation());

      this.pillBtn = document.createElement('button');
      this.pillBtn.type = 'button';
      this.pillBtn.className = 'bq-pill-btn';
      this.pillDot = document.createElement('span');
      this.pillDot.className = 'bq-dot';
      this.pillText = document.createElement('span');
      this.pillText.textContent = 'AI字幕';
      this.pillBtn.appendChild(this.pillDot);
      this.pillBtn.appendChild(this.pillText);
      this.pillBtn.addEventListener('click', () => this.togglePanel());

      this.panelEl = document.createElement('div');
      this.panelEl.className = 'bq-panel';

      const header = document.createElement('div');
      header.className = 'bq-panel-header';
      const title = document.createElement('span');
      title.className = 'bq-panel-title';
      title.textContent = 'BiliQwen AI 双语字幕';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'bq-close-btn';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => this.togglePanel(false));
      header.appendChild(title);
      header.appendChild(closeBtn);

      this.officialHintEl = document.createElement('div');
      this.officialHintEl.className = 'bq-official-hint';
      this.officialHintEl.style.display = 'none';
      this.officialHintEl.textContent = '检测到本视频已有 B 站官方字幕（仍可手动开启 AI 字幕）';

      this.statusEl = document.createElement('div');
      this.statusEl.className = 'bq-status-box';
      this.statusEl.textContent = '待机中：点击下方按钮按需切片识别并翻译';

      this.primaryBtn = document.createElement('button');
      this.primaryBtn.type = 'button';
      this.primaryBtn.className = 'bq-primary-btn';
      this.primaryBtn.textContent = '开启 AI 双语字幕';
      this.primaryBtn.addEventListener('click', () => {
        if (this.callbacks.onToggleEnabled) this.callbacks.onToggleEnabled();
      });

      const slicesWrap = document.createElement('div');
      slicesWrap.className = 'bq-slices-wrap';
      const slicesLabel = document.createElement('div');
      slicesLabel.className = 'bq-slices-label';
      const lblLeft = document.createElement('span');
      lblLeft.textContent = '按需切片进度（点击可强制触发/重试）';
      this.slicesInfoEl = document.createElement('span');
      this.slicesInfoEl.textContent = '0/0';
      slicesLabel.appendChild(lblLeft);
      slicesLabel.appendChild(this.slicesInfoEl);
      this.slicesBarEl = document.createElement('div');
      this.slicesBarEl.className = 'bq-slices-bar';
      slicesWrap.appendChild(slicesLabel);
      slicesWrap.appendChild(this.slicesBarEl);

      // Quick selects
      const selectRow = document.createElement('div');
      selectRow.className = 'bq-row';

      this.langSelect = document.createElement('select');
      this.langSelect.className = 'bq-select';
      this.langSelect.title = '目标翻译语言';
      for (const lang of TARGET_LANGUAGES) {
        const opt = document.createElement('option');
        opt.value = lang.code;
        opt.textContent = lang.name;
        this.langSelect.appendChild(opt);
      }
      this.langSelect.addEventListener('change', () => {
        if (this.callbacks.onTargetLanguageChange) {
          this.callbacks.onTargetLanguageChange(this.langSelect.value);
        }
      });

      this.modeSelect = document.createElement('select');
      this.modeSelect.className = 'bq-select';
      this.modeSelect.title = '字幕显示模式';
      const modes = [
        { v: 'bilingual_trans_top', t: '双语（译文在上）' },
        { v: 'bilingual_orig_top', t: '双语（原文在上）' },
        { v: 'trans_only', t: '仅显示译文' },
        { v: 'orig_only', t: '仅原文（停翻译）' },
        { v: 'hidden', t: '隐藏并暂停字幕' }
      ];
      for (const m of modes) {
        const opt = document.createElement('option');
        opt.value = m.v;
        opt.textContent = m.t;
        this.modeSelect.appendChild(opt);
      }
      this.modeSelect.addEventListener('change', () => {
        if (this.callbacks.onDisplayModeChange) {
          this.callbacks.onDisplayModeChange(this.modeSelect.value);
        }
      });

      selectRow.appendChild(this.langSelect);
      selectRow.appendChild(this.modeSelect);

      // Bilingual Danmaku row
      const dmRow = document.createElement('div');
      dmRow.className = 'bq-dm-row';
      const dmLbl = document.createElement('label');
      dmLbl.className = 'bq-dm-toggle-lbl';
      this.dmCheckbox = document.createElement('input');
      this.dmCheckbox.type = 'checkbox';
      this.dmCheckbox.addEventListener('change', () => {
        if (this.callbacks.onDanmakuToggle) {
          this.callbacks.onDanmakuToggle(this.dmCheckbox.checked);
        }
      });
      const dmText = document.createElement('span');
      dmText.textContent = '双语精选弹幕';
      dmLbl.appendChild(this.dmCheckbox);
      dmLbl.appendChild(dmText);

      this.dmModeSelect = document.createElement('select');
      this.dmModeSelect.className = 'bq-select';
      this.dmModeSelect.style.maxWidth = '135px';
      [
        { v: 'both', t: '内联 + 悬浮流' },
        { v: 'inline', t: '仅原弹幕内联' },
        { v: 'panel', t: '仅左下双语流' }
      ].forEach((optItem) => {
        const o = document.createElement('option');
        o.value = optItem.v;
        o.textContent = optItem.t;
        this.dmModeSelect.appendChild(o);
      });
      this.dmModeSelect.addEventListener('change', () => {
        if (this.callbacks.onDanmakuModeChange) {
          this.callbacks.onDanmakuModeChange(this.dmModeSelect.value);
        }
      });
      dmRow.appendChild(dmLbl);
      dmRow.appendChild(this.dmModeSelect);

      // Danmaku slices progress (mirrors subtitle slice chips)
      this.dmSlicesWrap = document.createElement('div');
      this.dmSlicesWrap.className = 'bq-dm-slices-wrap';
      this.dmSlicesWrap.style.display = 'none';
      const dmSlicesLabel = document.createElement('div');
      dmSlicesLabel.className = 'bq-slices-label';
      const dmLblLeft = document.createElement('span');
      dmLblLeft.textContent = '弹幕切片进度（点击可触发/重试）';
      this.dmSlicesInfoEl = document.createElement('span');
      this.dmSlicesInfoEl.textContent = '0/0';
      dmSlicesLabel.appendChild(dmLblLeft);
      dmSlicesLabel.appendChild(this.dmSlicesInfoEl);
      this.dmSlicesBarEl = document.createElement('div');
      this.dmSlicesBarEl.className = 'bq-slices-bar';
      this.dmStatusLineEl = document.createElement('div');
      this.dmStatusLineEl.className = 'bq-dm-status-line';
      this.dmStatusLineEl.textContent = '弹幕待机中';
      this.dmSlicesWrap.appendChild(dmSlicesLabel);
      this.dmSlicesWrap.appendChild(this.dmSlicesBarEl);
      this.dmSlicesWrap.appendChild(this.dmStatusLineEl);

      // Action buttons
      const actionsRow = document.createElement('div');
      actionsRow.className = 'bq-actions-row';

      const btnRetrans = this.createMiniBtn('重翻本片', '复用 ASR 缓存，用最新术语/Prompt 重新翻译', () => {
        if (this.callbacks.onRetranslate) this.callbacks.onRetranslate();
      });
      const btnExport = this.createMiniBtn('导出SRT', '导出当前已生成的字幕文件', () => {
        if (this.callbacks.onExportSrt) this.callbacks.onExportSrt();
      });
      const btnClear = this.createMiniBtn('清缓存', '清除当前视频的 ASR 与翻译缓存', () => {
        if (this.callbacks.onClearCache) this.callbacks.onClearCache();
      });
      const btnOpts = this.createMiniBtn('⚙ 设置', '打开完整设置（API/术语表/Prompt/样式）', () => {
        if (this.callbacks.onOpenOptions) this.callbacks.onOpenOptions();
      });

      actionsRow.appendChild(btnRetrans);
      actionsRow.appendChild(btnExport);
      actionsRow.appendChild(btnClear);
      actionsRow.appendChild(btnOpts);

      this.panelEl.appendChild(header);
      this.panelEl.appendChild(this.officialHintEl);
      this.panelEl.appendChild(this.statusEl);
      this.panelEl.appendChild(this.primaryBtn);
      this.panelEl.appendChild(slicesWrap);
      this.panelEl.appendChild(selectRow);
      this.panelEl.appendChild(dmRow);
      this.panelEl.appendChild(this.dmSlicesWrap);
      this.panelEl.appendChild(actionsRow);

      this.billingFootEl = document.createElement('div');
      this.billingFootEl.className = 'bq-billing-foot';
      this.panelEl.appendChild(this.billingFootEl);
      this.renderBillingFooter();

      this.widgetRoot.appendChild(this.pillBtn);
      this.widgetRoot.appendChild(this.panelEl);

      container.appendChild(this.subContainer);
      container.appendChild(this.widgetRoot);

      this.applySettings(settings);
      if (this.callbacks.onMounted) {
        this.callbacks.onMounted();
      }
      return true;
    }

    createMiniBtn(label, title, onClick) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bq-mini-btn';
      btn.textContent = label;
      btn.title = title;
      btn.addEventListener('click', onClick);
      return btn;
    }

    attachDragEvents() {
      this.dragController = new AbortController();
      const { signal } = this.dragController;
      this.subContainer.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        this.isDragging = true;
        this.dragStartY = e.clientY;
        this.dragStartBottom = Number(this.settings && this.settings.bottomOffsetPercent) || 8;
        this.subContainer.classList.add('bq-dragging');
      }, { signal });

      window.addEventListener('mousemove', (e) => {
        if (!this.isDragging || !this.hostEl) return;
        const rect = this.hostEl.getBoundingClientRect();
        if (!rect.height) return;
        const deltaY = this.dragStartY - e.clientY;
        const deltaPct = (deltaY / rect.height) * 100;
        const nextPct = Math.max(2, Math.min(82, Math.round((this.dragStartBottom + deltaPct) * 10) / 10));
        this.subContainer.style.bottom = `${nextPct}%`;
        if (this.settings) this.settings.bottomOffsetPercent = nextPct;
      }, { signal });

      window.addEventListener('mouseup', () => {
        if (!this.isDragging) return;
        this.isDragging = false;
        if (this.subContainer) this.subContainer.classList.remove('bq-dragging');
        if (this.callbacks.onBottomOffsetChange && this.settings) {
          this.callbacks.onBottomOffsetChange(this.settings.bottomOffsetPercent);
        }
      }, { signal });
    }

    togglePanel(forceState) {
      this.isOpen = typeof forceState === 'boolean' ? forceState : !this.isOpen;
      if (this.widgetRoot) {
        this.widgetRoot.classList.toggle('bq-open', this.isOpen);
      }
      if (this.isOpen && this.callbacks.onPanelOpen) {
        this.callbacks.onPanelOpen();
      }
    }

    applySettings(settings) {
      this.settings = settings;
      if (!this.subContainer || !settings) return;

      this.subContainer.style.setProperty('--bq-font-trans', `${settings.fontSizeTrans || 24}px`);
      this.subContainer.style.setProperty('--bq-font-orig', `${settings.fontSizeOrig || 17}px`);
      this.subContainer.style.setProperty('--bq-color-trans', settings.colorTrans || '#FFFFFF');
      this.subContainer.style.setProperty('--bq-color-orig', settings.colorOrig || '#E5E7EB');
      this.subContainer.style.setProperty('--bq-bg-opacity', String(settings.bgOpacity ?? 0.62));
      this.subContainer.style.bottom = `${settings.bottomOffsetPercent ?? 8}%`;

      if (this.langSelect && settings.targetLanguage) {
        this.langSelect.value = settings.targetLanguage;
      }
      if (this.modeSelect && settings.displayMode) {
        this.modeSelect.value = settings.displayMode;
      }
      if (this.dmCheckbox) {
        this.dmCheckbox.checked = Boolean(settings.danmakuEnabled);
      }
      if (this.dmSlicesWrap) {
        this.dmSlicesWrap.style.display = settings.danmakuEnabled ? 'block' : 'none';
      }
      if (this.dmModeSelect && settings.danmakuDisplayMode) {
        this.dmModeSelect.value = settings.danmakuDisplayMode;
      }

      // Re-order lines based on displayMode
      const mode = settings.displayMode || 'bilingual_trans_top';
      if (mode === 'bilingual_orig_top') {
        this.subBox.appendChild(this.origEl);
        this.subBox.appendChild(this.transEl);
      } else {
        this.subBox.appendChild(this.transEl);
        this.subBox.appendChild(this.origEl);
      }
      this.lastCueKey = ''; // Force re-render
    }

    setOfficialSubtitleHint(info) {
      if (!this.officialHintEl) return;
      if (!info || !info.hasOfficial) {
        this.officialHintEl.style.display = 'none';
        return;
      }

      this.officialHintEl.style.display = 'flex';
      this.officialHintEl.classList.toggle('bq-using-official', Boolean(info.usingOfficial));
      this.officialHintEl.innerHTML = '';

      const span = document.createElement('span');
      const trackName = (info.track && info.track.lan_doc) || '自带字幕';
      if (info.usingOfficial) {
        span.textContent = `✓ 已复用 B 站${trackName}（0 ASR 费用）`;
      } else if (info.forcedAsr) {
        span.textContent = `已手动改用千问 ASR（本片有${trackName}）`;
      } else if (info.usableOfficial === false) {
        span.textContent = `本片仅有${trackName}（按设置跳过，改用千问ASR）`;
      } else {
        span.textContent = `检测到 B 站${trackName}，免语音识别费用，翻译按所选模型计费`;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bq-source-switch-btn';
      btn.textContent = info.forcedAsr ? '切回自带字幕' : '改用千问ASR';
      btn.addEventListener('click', () => {
        if (this.callbacks.onToggleForceAsr) {
          this.callbacks.onToggleForceAsr(!info.forcedAsr);
        }
      });

      this.officialHintEl.appendChild(span);
      this.officialHintEl.appendChild(btn);
    }

    formatUsdCompact(usd) {
      const n = Number(usd) || 0;
      if (n <= 0) return '$0.00';
      if (n < 0.01) return `$${n.toFixed(4)}`;
      if (n < 1) return `$${n.toFixed(3)}`;
      return `$${n.toFixed(2)}`;
    }

    renderBillingFooter() {
      if (!this.billingFootEl) return;
      const usage = this.lastBilling && this.lastBilling.usage;
      const budgetUsd =
        (this.lastBilling && this.lastBilling.budgetUsd) ||
        (this.settings && this.settings.monthlyBudgetUsd) ||
        10;

      const usd = usage ? Number(usage.totalUsd) || 0 : 0;
      const budget = Math.max(0.1, Number(budgetUsd) || 10);
      const asrMin = usage ? ((usage.asrSeconds || 0) / 60).toFixed(1) : '0.0';
      const reqCount = usage ? Number(usage.totalRequests) || 0 : 0;
      const hasUnpriced = Boolean(usage?.hasUnpricedModels || usage?.hasUnpricedAsr);
      const color =
        hasUnpriced && usd === 0
          ? '#fbbf24'
          : usd / budget >= 0.9
            ? '#f87171'
            : usd / budget >= 0.7
              ? '#fbbf24'
              : '#34d399';

      this.billingFootEl.innerHTML = '';
      const left = document.createElement('span');
      left.textContent = `本月预估 · ASR ${asrMin}m${usage?.hasUnpricedAsr ? '（未定价）' : ''}`;
      if (reqCount > 0) {
        left.title = `本月已记录 ${reqCount} 次翻译请求（入 ${(usage.totalPromptTokens || 0).toLocaleString()} / 出 ${(usage.totalOutputTokens || 0).toLocaleString()} tokens）`;
      }

      const rightWrap = document.createElement('span');
      rightWrap.style.display = 'inline-flex';
      rightWrap.style.alignItems = 'center';
      rightWrap.style.gap = '8px';

      const diagBtn = document.createElement('button');
      diagBtn.type = 'button';
      diagBtn.textContent = '复制日志';
      diagBtn.title = '复制最近运行诊断日志，方便排查异常';
      diagBtn.style.cssText =
        'background:none;border:none;color:#9ca3af;cursor:pointer;font-size:10px;padding:0;text-decoration:underline;';
      diagBtn.addEventListener('click', () => {
        if (this.callbacks.onCopyDiagLog) this.callbacks.onCopyDiagLog();
      });

      const right = document.createElement('strong');
      right.style.color = color;
      if (hasUnpriced && usd === 0) {
        right.textContent = '费用未定价';
        right.title = '请到「⚙ 设置 → 本月账单统计」核对翻译与语音识别单价';
      } else {
        right.textContent = `${this.formatUsdCompact(usd)} / $${budget.toFixed(2)}`;
      }

      rightWrap.appendChild(diagBtn);
      rightWrap.appendChild(right);
      this.billingFootEl.appendChild(left);
      this.billingFootEl.appendChild(rightWrap);
    }

    setBillingSummary(usage, budgetUsd) {
      if (!usage) return;
      this.lastBilling = { usage, budgetUsd };
      this.renderBillingFooter();
    }

    setStatus({ enabled, busy, error, text, pillLabel }) {
      if (!this.statusEl) return;
      this.statusEl.textContent = text || '';
      this.statusEl.classList.toggle('bq-error', Boolean(error));

      if (this.primaryBtn) {
        this.primaryBtn.textContent = enabled ? '暂停 AI 字幕调度' : '开启 AI 双语字幕';
        this.primaryBtn.classList.toggle('bq-stop', Boolean(enabled));
      }

      if (this.pillDot && this.pillText && this.pillBtn) {
        this.pillDot.className = 'bq-dot';
        if (error) {
          this.pillDot.classList.add('bq-dot-error');
        } else if (busy) {
          this.pillDot.classList.add('bq-dot-busy');
        } else if (enabled) {
          this.pillDot.classList.add('bq-dot-active');
        }
        this.pillBtn.classList.toggle('bq-busy', Boolean(busy || error));
        this.pillText.textContent = pillLabel || (enabled ? 'AI字幕中' : 'AI字幕');
      }
    }

    renderSlices(slices, sliceStates, currentSliceIndex) {
      if (!this.slicesBarEl) return;
      const total = slices.length;
      let readyCount = 0;
      for (const st of sliceStates.values()) {
        if (st && st.status === 'ready') readyCount++;
      }
      if (this.slicesInfoEl) {
        this.slicesInfoEl.textContent = `${readyCount}/${total} 片就绪`;
      }

      this.slicesBarEl.innerHTML = '';
      for (const s of slices) {
        const st = sliceStates.get(s.index) || { status: 'idle' };
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `bq-slice-chip bq-st-${st.status}`;
        if (s.index === currentSliceIndex) {
          chip.classList.add('bq-st-current');
        }
        chip.textContent = String(s.index + 1);
        const statusTextMap = {
          idle: '待机（按需触发）',
          slicing: '提取切片音频中',
          asr: '千问 ASR 识别中',
          translating: '大模型翻译中',
          ready: '已就绪',
          error: `失败: ${st.error || '点击重试'}`
        };
        chip.title = `切片 ${s.index + 1} (${formatTimeShort(s.nomStart)} - ${formatTimeShort(s.nomEnd)})\n状态: ${statusTextMap[st.status] || st.status}`;
        chip.addEventListener('click', () => {
          if (this.callbacks.onSliceClick) this.callbacks.onSliceClick(s.index);
        });
        this.slicesBarEl.appendChild(chip);
      }
    }

    renderDanmakuSlices(slices, dmSliceStates, currentSliceIndex, enabled) {
      if (!this.dmSlicesWrap || !this.dmSlicesBarEl) return;
      this.dmSlicesWrap.style.display = enabled ? 'block' : 'none';
      if (!enabled) return;

      const list = Array.isArray(slices) ? slices : [];
      const total = list.length;
      let readyCount = 0;
      let busyDesc = '';
      let errorDesc = '';
      let latestReadyDesc = '';

      for (const s of list) {
        const st = dmSliceStates && dmSliceStates.get(s.index);
        if (!st) continue;
        if (st.status === 'ready') {
          readyCount++;
          if (s.index === currentSliceIndex || !latestReadyDesc) {
            const secStr = st.cached
              ? '本地缓存 · 0费用'
              : st.elapsedMs > 0
                ? `${(st.elapsedMs / 1000).toFixed(1)}s`
                : '0 Token';
            const modelStr = st.cached ? '' : st.model ? ` · ${st.model}` : '';
            const countStr =
              st.translatedCount !== undefined && st.itemCount
                ? `${st.translatedCount}/${st.itemCount}条`
                : `${st.itemCount || 0}条`;
            latestReadyDesc = `弹幕片 ${s.index + 1} 已就绪（${countStr} · ${secStr}${modelStr}）`;
          }
        } else if (st.status === 'partial') {
          const countStr =
            st.translatedCount !== undefined && st.itemCount
              ? `${st.translatedCount}/${st.itemCount}条`
              : `${st.itemCount || 0}条`;
          if (!errorDesc) {
            errorDesc = `弹幕片 ${s.index + 1} 部分完成（${st.batchProgress || ''} · ${countStr}）：${st.error || '点击补翻'}`;
          }
        } else if (st.status === 'translating') {
          const batchStr = st.batchProgress ? ` 批 ${st.batchProgress}` : '';
          const modelStr = st.model ? ` (${st.model})` : '';
          if (!busyDesc) {
            busyDesc = `弹幕片 ${s.index + 1}${batchStr} 翻译中 · ${st.itemCount || 0}条${modelStr}...`;
          }
        } else if (st.status === 'loading_seg' && !busyDesc) {
          busyDesc = `弹幕片 ${s.index + 1} 拉取 B 站弹幕分段中...`;
        } else if (st.status === 'waiting_seg' && !busyDesc) {
          busyDesc = `弹幕片 ${s.index + 1} 等待 B 站加载 6 分钟分段...`;
        } else if (st.status === 'error' && !errorDesc) {
          errorDesc = `弹幕片 ${s.index + 1} 失败：${st.error || '点击重试'}`;
        }
      }

      if (this.dmSlicesInfoEl) {
        this.dmSlicesInfoEl.textContent = `${readyCount}/${total} 片就绪`;
      }

      this.dmSlicesBarEl.innerHTML = '';
      for (const s of list) {
        const st = (dmSliceStates && dmSliceStates.get(s.index)) || { status: 'idle' };
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `bq-slice-chip bq-st-${st.status}`;
        if (s.index === currentSliceIndex) {
          chip.classList.add('bq-st-current');
        }
        chip.textContent = String(s.index + 1);
        const countLabel =
          st.translatedCount !== undefined && st.itemCount
            ? `${st.translatedCount}/${st.itemCount} 条`
            : `${st.itemCount || 0} 条`;
        const statusTextMap = {
          idle: '待机（进入前一片后自动预载）',
          loading_seg: '拉取 B 站 seg.so 弹幕分段中',
          waiting_seg: '等待 B 站加载该 6 分钟弹幕分段',
          translating: `翻译中${st.batchProgress ? `（批 ${st.batchProgress}）` : ''}${st.model ? ` · ${st.model}` : ''}`,
          partial: `部分完成（${st.batchProgress || ''} · ${countLabel} · ${st.error || '点击补翻缺失部分'}）`,
          ready: `已就绪（${countLabel}${st.elapsedMs ? ` · ${(st.elapsedMs / 1000).toFixed(1)}s` : st.cached ? ' · 本地缓存(0费用)' : ''}）`,
          error: `失败: ${st.error || '点击重试'}`
        };
        chip.title = `弹幕片 ${s.index + 1} (${formatTimeShort(s.nomStart)} - ${formatTimeShort(s.nomEnd)})\n状态: ${statusTextMap[st.status] || st.status}`;
        chip.addEventListener('click', () => {
          if (this.callbacks.onDanmakuSliceClick) this.callbacks.onDanmakuSliceClick(s.index);
        });
        this.dmSlicesBarEl.appendChild(chip);
      }

      if (this.dmStatusLineEl) {
        const isErr = Boolean(!busyDesc && errorDesc);
        this.dmStatusLineEl.classList.toggle('bq-dm-err', isErr);
        this.dmStatusLineEl.textContent =
          busyDesc || errorDesc || latestReadyDesc || (total > 0 ? '弹幕待机中（播放后自动按片翻译）' : '等待视频时长信息...');
      }
    }

    renderCue(cue) {
      if (!this.subContainer || !this.settings) return;
      const mode = this.settings.displayMode || 'bilingual_trans_top';
      if (!cue || mode === 'hidden') {
        if (this.lastCueKey !== '__empty__') {
          this.subContainer.classList.add('bq-empty');
          this.transEl.textContent = '';
          this.origEl.textContent = '';
          this.lastCueKey = '__empty__';
        }
        return;
      }

      const key = `${mode}|${cue.start}|${cue.text}|${cue.trans || ''}`;
      if (key === this.lastCueKey) return;
      this.lastCueKey = key;

      this.subContainer.classList.remove('bq-empty');
      if (mode === 'trans_only') {
        this.transEl.style.display = 'block';
        this.origEl.style.display = 'none';
        this.transEl.textContent = cue.trans || cue.text;
      } else if (mode === 'orig_only') {
        this.transEl.style.display = 'none';
        this.origEl.style.display = 'block';
        this.origEl.textContent = cue.text;
      } else {
        this.transEl.style.display = cue.trans ? 'block' : 'none';
        this.origEl.style.display = 'block';
        this.transEl.textContent = cue.trans || '';
        this.origEl.textContent = cue.text;
      }
    }

    unmount() {
      this.dragController?.abort();
      this.dragController = null;
      this.isDragging = false;
      if (this.subContainer && this.subContainer.parentNode) {
        this.subContainer.parentNode.removeChild(this.subContainer);
      }
      if (this.widgetRoot && this.widgetRoot.parentNode) {
        this.widgetRoot.parentNode.removeChild(this.widgetRoot);
      }
      this.hostEl = null;
      this.subContainer = null;
      this.widgetRoot = null;
      this.lastCueKey = '';
    }
  }

  globalScope.BiliSubtitleOverlay = BiliSubtitleOverlay;
})(window);
