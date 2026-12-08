import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  ViewEncapsulation,
  signal,
} from '@angular/core';

type NodePoint = {
  id: number;
  x: number;
  y: number;
  r: number;
  label: string;
};

type Edge = {
  a: number;
  b: number;
};

@Component({
  selector: 'app-canvas-spike',
  imports: [],
  templateUrl: './canvas-spike.html',
  styleUrl: './canvas-spike.scss',
  encapsulation: ViewEncapsulation.None,
})
export class CanvasSpike implements AfterViewInit, OnDestroy {
  @ViewChild('stage', { static: true })
  private stageRef!: ElementRef<HTMLDivElement>;

  @ViewChild('canvasHost', { static: true })
  private canvasRef!: ElementRef<HTMLCanvasElement>;

  @ViewChild('overlayCard', { static: true })
  private overlayRef!: ElementRef<HTMLDivElement>;

  @ViewChild('overlayTitle', { static: true })
  private overlayTitleRef!: ElementRef<HTMLSpanElement>;

  readonly fps = signal(0);
  readonly drawTime = signal(0);
  readonly visibleNodes = signal(0);
  readonly visibleEdges = signal(0);
  readonly nodeCount = signal(0);
  readonly edgeCount = signal(0);
  readonly benchmark = signal('Ready · 拖拽平移，滚轮缩放');
  readonly diag = signal('booting…');
  readonly labels = signal(true);

  private ctx: CanvasRenderingContext2D | null = null;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private nodes: NodePoint[] = [];
  private edges: Edge[] = [];
  private camera = { x: 0, y: 0, scale: 0.55 };
  private selected: NodePoint | null = null;
  private pointer: { id: number; x: number; y: number } | null = null;
  private dragged = false;

  private raf = 0;
  private benchRaf = 0;
  private benchRunning = false;
  private benchBase = { ...this.camera };
  private resizeObserver: ResizeObserver | null = null;

  private labelsEnabled = true;
  private seed = 20261207;
  private colors = { ink: '#2b2a26', moss: '#6f7d6a' };

  private frameTimes: number[] = [];
  private benchFrameTimes: number[] = [];
  private lastFrameAt = 0;
  private lastStatsAt = 0;
  private currentVisibleNodes = 0;
  private currentVisibleEdges = 0;
  private currentDrawTime = 0;

  ngAfterViewInit(): void {
    const canvas = this.canvasRef.nativeElement;
    canvas.addEventListener('pointerdown', this.onPointerDown);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerup', this.onPointerUp);
    canvas.addEventListener('pointercancel', this.onPointerUp);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('resize', this.onResize);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.stageRef.nativeElement);

    this.readColors();
    this.generate();
    this.resize();
    this.firstPaint();
    requestAnimationFrame(() => this.firstPaint());

    if (new URLSearchParams(window.location.search).get('bench') === '1') {
      this.runCpuBenchmark();
    }
  }

  ngOnDestroy(): void {
    const canvas = this.canvasRef.nativeElement;
    canvas.removeEventListener('pointerdown', this.onPointerDown);
    canvas.removeEventListener('pointermove', this.onPointerMove);
    canvas.removeEventListener('pointerup', this.onPointerUp);
    canvas.removeEventListener('pointercancel', this.onPointerUp);
    canvas.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('resize', this.onResize);
    this.resizeObserver?.disconnect();
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.benchRaf);
  }

  regenerate(): void {
    this.seed = (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
    this.generate();
    this.resetCamera();
    this.benchmark.set('Regenerated 5k');
  }

  resetCamera(): void {
    this.camera = { x: 0, y: 0, scale: 0.55 };
    this.selected = null;
    this.lastFrameAt = 0;
    this.frameTimes = [];
    this.scheduleRender();
  }

  toggleLabels(): void {
    this.labelsEnabled = !this.labelsEnabled;
    this.labels.set(this.labelsEnabled);
    this.scheduleRender();
  }

  runBenchmark(): void {
    if (this.benchRunning) {
      return;
    }

    this.benchRunning = true;
    this.benchBase = { ...this.camera };
    this.frameTimes = [];
    this.benchFrameTimes = [];
    this.lastFrameAt = 0;
    this.lastStatsAt = 0;
    this.benchmark.set('Running 5s pan…');

    const start = performance.now();
    let lastFrame = 0;

    const step = (now: number) => {
      const elapsed = now - start;
      const time = elapsed / 1000;

      if (lastFrame) {
        this.benchFrameTimes.push(now - lastFrame);
      }
      lastFrame = now;

      this.camera.x = this.benchBase.x + Math.cos(time * 0.9) * 800;
      this.camera.y = this.benchBase.y + Math.sin(time * 0.7) * 520;
      this.camera.scale = 0.5 + Math.sin(time * 0.6) * 0.16;

      try {
        this.render();
      } catch (error) {
        this.diag.set(`benchmark error: ${String(error)}`);
        this.benchRunning = false;
        return;
      }

      if (elapsed < 5000) {
        this.benchRaf = requestAnimationFrame(step);
      } else {
        this.finishBenchmark();
      }
    };

    this.benchRaf = requestAnimationFrame(step);
  }

  private runCpuBenchmark(): void {
    const base = { ...this.camera };
    const frames = 120;
    const times: number[] = [];

    for (let index = 0; index < frames; index += 1) {
      const time = (index / frames) * Math.PI * 2;
      this.camera.x = Math.cos(time) * 800;
      this.camera.y = Math.sin(time * 0.7) * 520;
      this.camera.scale = 0.5 + Math.sin(time * 0.6) * 0.16;

      const started = performance.now();
      this.render();
      times.push(performance.now() - started);
    }

    this.camera = { ...base };

    const avg = times.reduce((sum, time) => sum + time, 0) / times.length;
    const sorted = [...times].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? avg;

    this.benchmark.set(
      `CPU draw · avg ${avg.toFixed(2)} ms · p95 ${p95.toFixed(
        2,
      )} ms · ~${Math.round(1000 / avg)} fps ceiling · ${frames} frames · DPR ${this.dpr.toFixed(
        1,
      )}`,
    );

    this.updateStats();
    this.scheduleRender();
  }

  private finishBenchmark(): void {
    this.benchRunning = false;
    this.benchRaf = 0;

    const times = this.benchFrameTimes.filter((time) => time > 0);
    if (!times.length) {
      this.benchmark.set('No frames recorded');
      return;
    }

    const avg = times.reduce((sum, time) => sum + time, 0) / times.length;
    const sorted = [...times].sort((a, b) => a - b);
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? avg;
    const bestFrame = sorted[0] ?? avg;
    const worstFrame = sorted[sorted.length - 1] ?? avg;
    const avgFps = 1000 / avg;
    const minFps = 1000 / worstFrame;
    const maxFps = 1000 / bestFrame;

    this.benchmark.set(
      `5s pan · avg ${avgFps.toFixed(1)} fps · min ${minFps.toFixed(
        1,
      )} fps · max ${maxFps.toFixed(1)} fps · p95 frame ${p95.toFixed(
        1,
      )} ms · ${times.length} frames · DPR ${this.dpr.toFixed(1)}`,
    );

    this.updateStats();
    this.camera = { ...this.benchBase };
    this.lastFrameAt = 0;
    this.scheduleRender();
  }

  private firstPaint(): void {
    try {
      this.resize();
      this.render();
    } catch (error) {
      this.diag.set(`render error: ${String(error)}`);
      console.error(error);
    }
  }

  private generate(): void {
    this.nodes = [];
    const clusterCount = 16;
    const centers = Array.from({ length: clusterCount }, (_, index) => {
      const angle = (index / clusterCount) * Math.PI * 2 + this.rand() * 0.25;
      const radius = 650 + this.rand() * 900;
      return {
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius * 0.7,
      };
    });
    const byCluster: number[][] = Array.from({ length: clusterCount }, () => []);

    for (let index = 0; index < 5000; index += 1) {
      const cluster = Math.floor(this.rand() * clusterCount);
      const angle = this.rand() * Math.PI * 2;
      const radius = Math.pow(this.rand(), 0.65) * 300;

      this.nodes.push({
        id: index,
        x: centers[cluster].x + Math.cos(angle) * radius,
        y: centers[cluster].y + Math.sin(angle) * radius,
        r: 1.2 + this.rand() * 2,
        label: `Thought ${index + 1}`,
      });
      byCluster[cluster].push(index);
    }

    this.edges = [];

    for (let index = 0; index < 6800; index += 1) {
      const list = byCluster[Math.floor(this.rand() * clusterCount)];
      if (list.length < 2) {
        continue;
      }

      const a = list[Math.floor(this.rand() * list.length)];
      const b = list[Math.floor(this.rand() * list.length)];

      if (a !== b) {
        this.edges.push({ a, b });
      }
    }

    for (let index = 0; index < 200; index += 1) {
      const a = Math.floor(this.rand() * this.nodes.length);
      const b = Math.floor(this.rand() * this.nodes.length);

      if (a !== b) {
        this.edges.push({ a, b });
      }
    }

    this.nodeCount.set(this.nodes.length);
    this.edgeCount.set(this.edges.length);
    this.selected = null;
  }

  private rand(): number {
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  private readColors(): void {
    const styles = getComputedStyle(document.body);
    this.colors.ink = styles.getPropertyValue('--ink').trim() || '#2b2a26';
    this.colors.moss = styles.getPropertyValue('--moss').trim() || '#6f7d6a';
  }

  private resize(): void {
    const stage = this.stageRef.nativeElement;
    const canvas = this.canvasRef.nativeElement;
    const rect = stage.getBoundingClientRect();

    if (rect.width < 2 || rect.height < 2) {
      return;
    }

    this.width = rect.width;
    this.height = rect.height;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    canvas.width = Math.floor(this.width * this.dpr);
    canvas.height = Math.floor(this.height * this.dpr);
    canvas.style.width = `${this.width}px`;
    canvas.style.height = `${this.height}px`;

    this.ctx = canvas.getContext('2d');
    this.ctx?.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.diag.set(
      `stage ${this.width.toFixed(0)}×${this.height.toFixed(0)} · canvas ${canvas.width}×${
        canvas.height
      } · ctx ${this.ctx ? 'ok' : 'null'} · dpr ${this.dpr}`,
    );
    this.render();
  }

  private scheduleRender(): void {
    if (this.raf) {
      return;
    }

    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      try {
        this.render();
      } catch (error) {
        this.diag.set(`render error: ${String(error)}`);
        console.error(error);
      }
    });
  }

  private render(): void {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }

    const started = performance.now();
    const { width, height, camera, colors } = this;
    const halfWidth = width / 2;
    const halfHeight = height / 2;
    const margin = 40;
    const toX = (x: number) => (x - camera.x) * camera.scale + halfWidth;
    const toY = (y: number) => (y - camera.y) * camera.scale + halfHeight;

    ctx.clearRect(0, 0, width, height);

    let visibleEdges = 0;
    ctx.beginPath();

    for (const edge of this.edges) {
      const a = this.nodes[edge.a];
      const b = this.nodes[edge.b];
      if (!a || !b) {
        continue;
      }

      const ax = toX(a.x);
      const ay = toY(a.y);
      const bx = toX(b.x);
      const by = toY(b.y);

      if (
        (ax < -margin && bx < -margin) ||
        (ax > width + margin && bx > width + margin) ||
        (ay < -margin && by < -margin) ||
        (ay > height + margin && by > height + margin)
      ) {
        continue;
      }

      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      visibleEdges += 1;
    }

    ctx.globalAlpha = 0.12;
    ctx.strokeStyle = colors.ink;
    ctx.lineWidth = 0.8;
    ctx.stroke();
    ctx.globalAlpha = 1;

    let visibleNodes = 0;
    ctx.beginPath();

    for (const node of this.nodes) {
      const x = toX(node.x);
      const y = toY(node.y);

      if (x < -margin || x > width + margin || y < -margin || y > height + margin) {
        continue;
      }

      ctx.moveTo(x + node.r, y);
      ctx.arc(x, y, node.r, 0, Math.PI * 2);
      visibleNodes += 1;
    }

    ctx.globalAlpha = 0.45;
    ctx.fillStyle = colors.ink;
    ctx.fill();
    ctx.globalAlpha = 1;

    if (this.selected) {
      const x = toX(this.selected.x);
      const y = toY(this.selected.y);

      if (x > -margin && x < width + margin && y > -margin && y < height + margin) {
        ctx.beginPath();
        ctx.arc(x, y, this.selected.r + 3, 0, Math.PI * 2);
        ctx.fillStyle = colors.moss;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(x, y, this.selected.r + 8, 0, Math.PI * 2);
        ctx.strokeStyle = colors.moss;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    if (this.labelsEnabled && camera.scale > 0.8) {
      let count = 0;
      ctx.fillStyle = colors.ink;
      ctx.globalAlpha = 0.65;
      ctx.font = '9px "Inter", system-ui, sans-serif';

      for (const node of this.nodes) {
        if (count >= 250) {
          break;
        }

        const x = toX(node.x);
        const y = toY(node.y);

        if (x < -margin || x > width + margin || y < -margin || y > height + margin) {
          continue;
        }

        ctx.fillText(node.label, x + 5, y + 3);
        count += 1;
      }

      ctx.globalAlpha = 1;
    }

    this.currentVisibleNodes = visibleNodes;
    this.currentVisibleEdges = visibleEdges;
    this.currentDrawTime = performance.now() - started;

    this.updateOverlay();
    this.recordFrame(started);
  }

  private updateOverlay(): void {
    const card = this.overlayRef.nativeElement;

    if (!this.selected) {
      card.classList.remove('visible');
      return;
    }

    const x = (this.selected.x - this.camera.x) * this.camera.scale + this.width / 2;
    const y = (this.selected.y - this.camera.y) * this.camera.scale + this.height / 2;

    if (x < -60 || x > this.width + 60 || y < -60 || y > this.height + 60) {
      card.classList.remove('visible');
      return;
    }

    this.overlayTitleRef.nativeElement.textContent = this.selected.label;
    card.style.transform = `translate(${x}px, ${y - 12}px) translate(-50%, -100%)`;
    card.classList.add('visible');
  }

  private recordFrame(started: number): void {
    const now = performance.now();

    if (this.lastFrameAt && now - this.lastFrameAt < 250) {
      this.frameTimes.push(now - this.lastFrameAt);
      if (this.frameTimes.length > 240) {
        this.frameTimes.shift();
      }
    }

    this.lastFrameAt = now;

    if (this.lastStatsAt === 0 || now - this.lastStatsAt > 500) {
      this.updateStats();
      this.lastStatsAt = now;
    }

    void started;
  }

  private updateStats(): void {
    const times = this.frameTimes.filter((time) => time > 0);
    const avg = times.length ? times.reduce((sum, time) => sum + time, 0) / times.length : 0;

    this.fps.set(avg ? 1000 / avg : 0);
    this.visibleNodes.set(this.currentVisibleNodes);
    this.visibleEdges.set(this.currentVisibleEdges);
    this.drawTime.set(this.currentDrawTime);
    this.diag.set(
      `visible ${this.currentVisibleNodes} nodes · ${
        this.currentVisibleEdges
      } edges · ${this.currentDrawTime.toFixed(2)} ms · dpr ${this.dpr}`,
    );
  }

  private screenToWorld(x: number, y: number): { x: number; y: number } {
    return {
      x: (x - this.width / 2) / this.camera.scale + this.camera.x,
      y: (y - this.height / 2) / this.camera.scale + this.camera.y,
    };
  }

  private hitTest(event: PointerEvent): void {
    const rect = this.canvasRef.nativeElement.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const halfWidth = this.width / 2;
    const halfHeight = this.height / 2;

    let best: NodePoint | null = null;
    let bestDistance = 14;

    for (const node of this.nodes) {
      const screenX = (node.x - this.camera.x) * this.camera.scale + halfWidth;
      const screenY = (node.y - this.camera.y) * this.camera.scale + halfHeight;
      const distance = Math.hypot(screenX - x, screenY - y);

      if (distance < bestDistance) {
        best = node;
        bestDistance = distance;
      }
    }

    this.selected = best;
    this.scheduleRender();
  }

  private onPointerDown = (event: PointerEvent): void => {
    const canvas = this.canvasRef.nativeElement;
    canvas.setPointerCapture(event.pointerId);
    this.pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    this.dragged = false;
  };

  private onPointerMove = (event: PointerEvent): void => {
    if (!this.pointer || event.pointerId !== this.pointer.id) {
      return;
    }

    const dx = event.clientX - this.pointer.x;
    const dy = event.clientY - this.pointer.y;

    if (Math.abs(dx) + Math.abs(dy) > 1) {
      this.dragged = true;
    }

    this.camera.x -= dx / this.camera.scale;
    this.camera.y -= dy / this.camera.scale;
    this.pointer.x = event.clientX;
    this.pointer.y = event.clientY;
    this.scheduleRender();
  };

  private onPointerUp = (event: PointerEvent): void => {
    if (!this.pointer) {
      return;
    }

    const wasDragged = this.dragged;
    this.pointer = null;
    this.dragged = false;

    if (!wasDragged) {
      this.hitTest(event);
    }
  };

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault();

    const rect = this.canvasRef.nativeElement.getBoundingClientRect();
    const screenX = event.clientX - rect.left;
    const screenY = event.clientY - rect.top;
    const before = this.screenToWorld(screenX, screenY);
    const nextScale = Math.min(
      3,
      Math.max(0.15, this.camera.scale * Math.exp(-event.deltaY * 0.0012)),
    );

    this.camera.scale = nextScale;

    const after = this.screenToWorld(screenX, screenY);
    this.camera.x += before.x - after.x;
    this.camera.y += before.y - after.y;
    this.scheduleRender();
  };

  private onResize = (): void => {
    this.resize();
  };
}
