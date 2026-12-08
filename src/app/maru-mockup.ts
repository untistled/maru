// @ts-nocheck — M0 visual shell. The real graph/editor core will replace this.
export function initMaruMockup(): void {
  if ((window as any).__maruMockupReady) return;
  (window as any).__maruMockupReady = true;

  if (new URLSearchParams(window.location.search).get('still') === '1') {
    document.body.classList.add('still');
  }

  if (typeof window.requestAnimationFrame !== 'function') {
    (window as any).requestAnimationFrame = (cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(Date.now()), 16);
    (window as any).cancelAnimationFrame = (id: number) => window.clearTimeout(id);
  }

  /* Maru · interactive mockup
   No framework. Small enough to keep the design editable by hand. */

  const body = document.body;
  const app = document.querySelector('.app');
  const flowScreen = document.getElementById('flowScreen');
  const flowNodesEl = document.getElementById('flowNodes');
  const flowEdgesEl = document.getElementById('flowEdges');
  const atlasDotsEl = document.getElementById('atlasDots');
  const docPanel = document.getElementById('docPanel');
  const docTitle = document.getElementById('docTitle');
  const scrim = document.getElementById('scrim');
  const parkPopover = document.getElementById('parkPopover');
  const parkToggle = document.getElementById('parkToggle');
  const docBtn = document.getElementById('docBtn');
  const docClose = document.getElementById('docClose');
  const themeBtn = document.getElementById('themeBtn');

  /* ------------------------------------------------------------
   Flow data
   ------------------------------------------------------------ */

  const flowNodes = [
    {
      id: 'parent',
      title: '父亲的期待',
      x: 18,
      y: 50,
      cls: 'parent',
      kind: 'thought',
    },
    {
      id: 'q',
      title: '为什么我总是在开始前就放弃？',
      x: 43,
      y: 50,
      cls: 'focus',
      kind: 'question',
    },
    {
      id: 'fear',
      title: '害怕做得不够好',
      x: 71,
      y: 33,
      cls: 'child',
    },
    {
      id: 'perf',
      title: '完美主义',
      x: 71,
      y: 49,
      cls: 'child',
    },
    {
      id: 'uni',
      title: '大学评价体系',
      x: 71,
      y: 65,
      cls: 'child',
    },
    {
      id: 'fail',
      title: '害怕失败',
      x: 43,
      y: 24,
      cls: 'assoc',
    },
    {
      id: 'avoid',
      title: '拖延',
      x: 43,
      y: 77,
      cls: 'assoc',
    },
    {
      id: 'rough',
      title: '先做一个粗糙版本',
      x: 88,
      y: 81,
      cls: 'small',
    },
  ];

  const flowEdges = [
    { from: 'parent', to: 'q', dashed: true, label: 'relates' },
    { from: 'q', to: 'fear', label: 'expands' },
    { from: 'q', to: 'perf' },
    { from: 'q', to: 'uni' },
    { from: 'fail', to: 'q', dashed: true },
    { from: 'q', to: 'avoid' },
    { from: 'uni', to: 'rough' },
  ];

  /* ------------------------------------------------------------
   Flow rendering
   ------------------------------------------------------------ */

  function renderFlow() {
    const selected = document.querySelector('.node.selected')?.dataset.id;
    const w = flowScreen.clientWidth;
    const h = flowScreen.clientHeight;

    if (!w || !h) return;

    flowNodesEl.innerHTML = flowNodes
      .map((node, index) => {
        const kind = node.kind === 'question' ? '<span class="node-kind">Question</span>' : '';
        const docMark = node.cls === 'focus' ? '<span class="doc-mark">▤</span>' : '';
        return `
        <button
          type="button"
          class="node ${node.cls}"
          data-id="${node.id}"
          style="left: ${node.x}%; top: ${node.y}%; --i: ${index}"
          aria-label="${node.title}"
        >
          ${kind}
          <span class="node-title">${node.title}</span>
          ${docMark}
        </button>
      `;
      })
      .join('');

    const byId = Object.fromEntries(flowNodes.map((node) => [node.id, node]));
    flowEdgesEl.setAttribute('viewBox', `0 0 ${w} ${h}`);

    flowEdgesEl.innerHTML = flowEdges
      .map((edge) => {
        const a = byId[edge.from];
        const b = byId[edge.to];
        if (!a || !b) return '';

        const x1 = (a.x / 100) * w;
        const y1 = (a.y / 100) * h;
        const x2 = (b.x / 100) * w;
        const y2 = (b.y / 100) * h;
        const dx = x2 - x1;
        const dy = y2 - y1;
        const horizontal = Math.abs(dx) >= Math.abs(dy);

        let d;
        if (horizontal) {
          const c = Math.max(30, Math.min(Math.abs(dx) * 0.5, 190));
          const sign = dx >= 0 ? 1 : -1;
          d = `M ${x1} ${y1} C ${x1 + sign * c} ${y1}, ${x2 - sign * c} ${y2}, ${x2} ${y2}`;
        } else {
          const c = Math.max(24, Math.min(Math.abs(dy) * 0.5, 150));
          const sign = dy >= 0 ? 1 : -1;
          d = `M ${x1} ${y1} C ${x1} ${y1 + sign * c}, ${x2} ${y2 - sign * c}, ${x2} ${y2}`;
        }

        const focus = edge.from === 'q' || edge.to === 'q' ? ' focus' : '';
        const dashed = edge.dashed ? ' dashed' : '';
        const label = edge.label
          ? `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 8}" text-anchor="middle">${edge.label}</text>`
          : '';

        return `<path class="edge${focus}${dashed}" d="${d}" />${label}`;
      })
      .join('');

    if (selected) selectNode(selected, false);
  }

  function selectNode(id, updateBeads = true) {
    document
      .querySelectorAll('.node')
      .forEach((node) => node.classList.toggle('selected', node.dataset.id === id));

    if (updateBeads) {
      document
        .querySelectorAll('.bead')
        .forEach((bead) => bead.classList.toggle('current', bead.dataset.node === id));
    }
  }

  /* ------------------------------------------------------------
   Atlas dots
   ------------------------------------------------------------ */

  let seed = 20261206;

  function rand() {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  }

  function centeredRandom() {
    return (rand() + rand() + rand() + rand() - 2) / 2;
  }

  function renderAtlasDots() {
    if (atlasDotsEl.childElementCount) return;

    const clusters = [
      { cx: 28, cy: 42, sx: 14, sy: 12, n: 46, tint: 'moss' },
      { cx: 69, cy: 38, sx: 11, sy: 9, n: 30, tint: 'clay' },
      { cx: 57, cy: 72, sx: 13, sy: 9, n: 34, tint: 'indigo' },
    ];

    const dots = [];

    for (const cluster of clusters) {
      for (let i = 0; i < cluster.n; i += 1) {
        const x = Math.min(96, Math.max(4, cluster.cx + centeredRandom() * cluster.sx));
        const y = Math.min(92, Math.max(8, cluster.cy + centeredRandom() * cluster.sy));
        const size = rand() > 0.82 ? 6.5 : 3.5 + rand() * 2.5;
        const tint = rand() > 0.58 ? cluster.tint : '';
        dots.push(
          `<span class="atlas-dot ${tint}" style="left: ${x.toFixed(2)}%; top: ${y.toFixed(2)}%; width: ${size.toFixed(1)}px; height: ${size.toFixed(1)}px"></span>`,
        );
      }
    }

    atlasDotsEl.innerHTML = dots.join('');
  }

  /* ------------------------------------------------------------
   Screens, doc, park, theme
   ------------------------------------------------------------ */

  function setMode(mode) {
    app.dataset.mode = mode;

    document.querySelectorAll('.screen').forEach((screen) => {
      screen.classList.toggle('active', screen.id === `${mode}Screen`);
    });

    document.querySelectorAll('.mode').forEach((button) => {
      button.classList.toggle('active', button.dataset.mode === mode);
    });

    closeDoc();
    closePark();

    if (mode === 'flow') {
      requestAnimationFrame(renderFlow);
    } else {
      renderAtlasDots();
    }
  }

  function openDoc(title) {
    if (title) docTitle.textContent = title;
    app.classList.add('doc-open');
    docPanel.classList.add('open');
    docPanel.setAttribute('aria-hidden', 'false');
    scrim.classList.add('show');
    closePark();
    window.setTimeout(() => docClose.focus(), 220);
  }

  function closeDoc() {
    app.classList.remove('doc-open');
    docPanel.classList.remove('open');
    docPanel.setAttribute('aria-hidden', 'true');
    scrim.classList.remove('show');
  }

  function toggleDoc() {
    if (docPanel.classList.contains('open')) {
      closeDoc();
    } else {
      openDoc();
    }
  }

  function closePark() {
    parkPopover.classList.remove('open');
    parkPopover.setAttribute('aria-hidden', 'true');
    parkToggle.setAttribute('aria-expanded', 'false');
  }

  function togglePark() {
    const open = !parkPopover.classList.contains('open');
    parkPopover.classList.toggle('open', open);
    parkPopover.setAttribute('aria-hidden', String(!open));
    parkToggle.setAttribute('aria-expanded', String(open));
    if (open) closeDoc();
  }

  function setTheme(theme) {
    body.dataset.theme = theme;
    themeBtn.textContent = theme === 'ink' ? '◑' : '◐';
    try {
      localStorage.setItem('maru-mockup-theme', theme);
    } catch {
      /* file:// or private mode */
    }
  }

  function toggleTheme() {
    setTheme(body.dataset.theme === 'ink' ? 'paper' : 'ink');
  }

  /* ------------------------------------------------------------
   Events
   ------------------------------------------------------------ */

  document.querySelectorAll('.mode').forEach((button) => {
    button.addEventListener('click', () => setMode(button.dataset.mode));
  });

  docBtn.addEventListener('click', () => openDoc());
  docClose.addEventListener('click', closeDoc);
  scrim.addEventListener('click', closeDoc);
  parkToggle.addEventListener('click', (event) => {
    event.stopPropagation();
    togglePark();
  });
  themeBtn.addEventListener('click', toggleTheme);

  document.addEventListener('click', (event) => {
    if (
      parkPopover.classList.contains('open') &&
      !parkPopover.contains(event.target) &&
      !parkToggle.contains(event.target)
    ) {
      closePark();
    }
  });

  flowNodesEl.addEventListener('click', (event) => {
    const node = event.target.closest('.node');
    if (!node) return;
    selectNode(node.dataset.id);
  });

  flowNodesEl.addEventListener('dblclick', (event) => {
    const node = event.target.closest('.node');
    if (!node) return;
    const title = node.querySelector('.node-title')?.textContent?.trim();
    openDoc(title);
  });

  document.querySelectorAll('.bead').forEach((bead) => {
    bead.addEventListener('click', () => {
      const id = bead.dataset.node;
      if (!id) return;
      selectNode(id);
      document.querySelectorAll('.bead').forEach((item) => {
        item.classList.toggle('current', item === bead);
      });
    });
  });

  document.querySelectorAll('.atlas-card').forEach((card) => {
    card.addEventListener('click', () => {
      const id = card.dataset.gotoFlow;
      setMode('flow');
      requestAnimationFrame(() => {
        selectNode(id);
        document.querySelectorAll('.bead').forEach((bead) => {
          bead.classList.toggle('current', bead.dataset.node === id);
        });
      });
    });
  });

  document.querySelectorAll('.chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('.chip').forEach((item) => item.classList.remove('active'));
      chip.classList.add('active');
    });
  });

  document.querySelectorAll('.block').forEach((block) => {
    block.addEventListener('click', (event) => {
      if (event.target.closest('.promote')) return;
      document.querySelectorAll('.block').forEach((item) => item.classList.remove('active'));
      block.classList.add('active');
    });
  });

  document.querySelectorAll('.promote').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const original = button.textContent;
      button.textContent = '已提升';
      window.setTimeout(() => {
        button.textContent = original;
      }, 1400);
    });
  });

  document.querySelectorAll('.pop-item').forEach((item) => {
    item.addEventListener('click', () => closePark());
  });

  document.querySelector('.pop-all')?.addEventListener('click', () => {
    setMode('atlas');
    closePark();
  });

  document.addEventListener('keydown', (event) => {
    const typing =
      event.target instanceof HTMLElement &&
      (event.target.tagName === 'INPUT' ||
        event.target.tagName === 'TEXTAREA' ||
        event.target.isContentEditable ||
        event.target.closest("[contenteditable='true']"));

    if (event.key === 'Escape') {
      closeDoc();
      closePark();
      return;
    }

    if (event.ctrlKey && event.shiftKey && event.code === 'Digit1') {
      window.location.search = '?spike=editor';
      return;
    }

    if (event.ctrlKey && event.shiftKey && event.code === 'Digit2') {
      window.location.search = '?spike=canvas';
      return;
    }

    if (event.ctrlKey && event.shiftKey && event.code === 'Digit3') {
      window.location.search = '?spike=vault';
      return;
    }

    if (event.ctrlKey && event.shiftKey && event.code === 'Digit4') {
      window.location.search = '?spike=flow';
      return;
    }

    if (typing) return;

    if (event.key === '1') setMode('flow');
    if (event.key === '2') setMode('atlas');
    if (event.key.toLowerCase() === 'd' && !event.metaKey && !event.ctrlKey) {
      toggleDoc();
    }
    if (event.key.toLowerCase() === 't' && !event.metaKey && !event.ctrlKey) {
      toggleTheme();
    }
  });

  /* ------------------------------------------------------------
   Boot
   ------------------------------------------------------------ */

  try {
    const savedTheme = localStorage.getItem('maru-mockup-theme');
    if (savedTheme === 'ink' || savedTheme === 'paper') {
      setTheme(savedTheme);
    }
  } catch {
    /* ignore */
  }

  const params = new URLSearchParams(window.location.search);
  if (params.get('theme') === 'ink') setTheme('ink');
  if (params.get('screen') === 'atlas') setMode('atlas');
  if (params.get('doc') === '1') openDoc();

  renderAtlasDots();
  requestAnimationFrame(renderFlow);

  let resizeFrame = 0;
  window.addEventListener('resize', () => {
    window.cancelAnimationFrame(resizeFrame);
    resizeFrame = window.requestAnimationFrame(() => {
      if (app.dataset.mode === 'flow') renderFlow();
    });
  });
}
