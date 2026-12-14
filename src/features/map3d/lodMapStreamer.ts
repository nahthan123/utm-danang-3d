import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { wgs84ToThree } from './threeBuilders';

export type MapVisualTheme = 'DARK_TACTICAL' | 'DAYLIGHT';

export interface LodMapCellManifest {
  id: string;
  col: number;
  row: number;
  file: string;
  sizeBytes: number;
  triangles: number;
  buildings: number;
  centerLocal: [number, number, number];
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
}

export interface LodMapManifest {
  name: string;
  originWgs84: {
    latitude: number;
    longitude: number;
    altitude_m: number;
  };
  groundOffsetY: number;
  overviewFile: string;
  overviewSizeBytes: number;
  overviewTriangles: number;
  cells: LodMapCellManifest[];
}

export interface LodMapStats {
  ready: boolean;
  loadingCount: number;
  activeHighCells: number;
  cachedHighCells: number;
  totalCells: number;
  modeLabel: string;
}

interface RuntimeCell {
  manifest: LodMapCellManifest;
  worldCenter: THREE.Vector3;
  overviewNode: THREE.Object3D | null;
  highGroup: THREE.Group | null;
  state: 'idle' | 'loading' | 'loaded' | 'error';
  wantHigh: boolean;
  lastUsedMs: number;
}

function applyMaterialTheme(mat: THREE.Material, theme: MapVisualTheme, maxAnisotropy: number): void {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std || !std.isMeshStandardMaterial) return;

  if (!std.userData.origColor) {
    std.userData.origColor = std.color.clone();
  }

  const name = std.name || '';
  const isAerial = name.startsWith('aerial_') || Boolean(std.map);
  const isCauRong = name === 'landmark_cau_rong';

  if (std.map) {
    std.map.colorSpace = THREE.SRGBColorSpace;
    std.map.anisotropy = maxAnisotropy;
    std.map.needsUpdate = true;
  }

  if (theme === 'DARK_TACTICAL') {
    if (isAerial) {
      std.color.set('#849bb8');
      std.roughness = 0.92;
      std.metalness = 0.04;
    } else if (isCauRong) {
      std.color.set('#f59e0b');
      std.emissive.set('#78350f');
      std.emissiveIntensity = 0.25;
      std.roughness = 0.45;
      std.metalness = 0.35;
    } else {
      const orig = std.userData.origColor as THREE.Color;
      const luma = orig.r * 0.299 + orig.g * 0.587 + orig.b * 0.114;
      if (luma < 0.78) {
        std.color.set('#28364b');
      } else if (luma < 0.85) {
        std.color.set('#334155');
      } else {
        std.color.set('#475569');
      }
      std.emissive.setHex(0x000000);
      std.emissiveIntensity = 0;
      std.roughness = 0.76;
      std.metalness = 0.16;
    }
  } else {
    if (isAerial) {
      std.color.set('#ffffff');
      std.roughness = 0.9;
      std.metalness = 0.02;
    } else if (isCauRong) {
      std.color.set('#eab308');
      std.emissive.setHex(0x000000);
      std.emissiveIntensity = 0;
      std.roughness = 0.5;
      std.metalness = 0.3;
    } else {
      std.color.copy(std.userData.origColor as THREE.Color);
      std.emissive.setHex(0x000000);
      std.emissiveIntensity = 0;
      std.roughness = 0.82;
      std.metalness = 0.05;
    }
  }
  std.needsUpdate = true;
}

export class DaNangLodMapStreamer {
  public readonly rootGroup: THREE.Group;
  private readonly baseUrl: string;
  private readonly maxAnisotropy: number;
  private readonly loader: GLTFLoader;
  private readonly onStatsChange?: (stats: LodMapStats) => void;

  private manifest: LodMapManifest | null = null;
  private cells: RuntimeCell[] = [];
  private overviewGroup: THREE.Group | null = null;
  private theme: MapVisualTheme;
  private disposed = false;
  private lastUpdateMs = 0;
  private activeLoads = 0;
  private lastStatsSignature = '';

  // Camera-aware LOD thresholds for 36 tiles (745m x 745m each, 20 km² total)
  private readonly maxOverviewCamY = 950;
  private readonly camNearRadius = 1100;
  private readonly focusNearRadius = 760;
  private readonly maxActiveHighCells = 6;
  private readonly maxConcurrentLoads = 2;
  private readonly maxCachedHighCells = 12;

  private readonly gridSize = 64;
  private readonly gridMin = -2236;
  private readonly gridSpan = 4472;
  private terrainHeightGrid: Float32Array | null = null;
  private mapAnchorXZ: { x: number; z: number } | null = null;

  constructor(options: {
    baseUrl?: string;
    maxAnisotropy?: number;
    initialTheme?: MapVisualTheme;
    onStatsChange?: (stats: LodMapStats) => void;
  }) {
    this.baseUrl = options.baseUrl ?? '/models/danang_map';
    this.maxAnisotropy = Math.min(8, options.maxAnisotropy ?? 4);
    this.theme = options.initialTheme ?? 'DARK_TACTICAL';
    this.onStatsChange = options.onStatsChange;

    THREE.Cache.enabled = true;
    this.loader = new GLTFLoader();

    this.rootGroup = new THREE.Group();
    this.rootGroup.name = 'DANANG_REAL_LOD_MAP';
  }

  public async init(): Promise<void> {
    try {
      const resp = await fetch(`${this.baseUrl}/manifest.json`);
      if (!resp.ok || this.disposed) return;
      const manifest = (await resp.json()) as LodMapManifest;
      if (this.disposed) return;

      this.manifest = manifest;
      const anchor = wgs84ToThree(
        manifest.originWgs84.latitude,
        manifest.originWgs84.longitude,
        manifest.originWgs84.altitude_m
      );
      this.rootGroup.position.set(anchor.x, 0, anchor.z);
      this.mapAnchorXZ = { x: anchor.x, z: anchor.z };

      this.cells = manifest.cells.map((c) => {
        const localCenter = new THREE.Vector3(c.centerLocal[0], c.centerLocal[1], c.centerLocal[2]);
        return {
          manifest: c,
          worldCenter: anchor.clone().add(localCenter),
          overviewNode: null,
          highGroup: null,
          state: 'idle',
          wantHigh: false,
          lastUsedMs: 0,
        };
      });

      this.emitStats();

      const gltf = await this.loader.loadAsync(`${this.baseUrl}/${manifest.overviewFile}`);
      if (this.disposed) {
        this.disposeObject(gltf.scene);
        return;
      }

      this.styleLoadedScene(gltf.scene);
      this.buildTerrainHeightGrid(gltf.scene);
      this.overviewGroup = gltf.scene;
      this.rootGroup.add(gltf.scene);

      for (const cell of this.cells) {
        cell.overviewNode = gltf.scene.getObjectByName(cell.manifest.id) ?? null;
      }

      this.emitStats();
    } catch (err) {
      console.warn('[DaNangLodMapStreamer] Failed to initialize LOD map:', err);
    }
  }

  private buildTerrainHeightGrid(sceneRoot: THREE.Object3D): void {
    const n = this.gridSize;
    const grid = new Float32Array(n * n);
    grid.fill(Infinity);

    sceneRoot.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const hasAerial = mats.some((m) => {
        const std = m as THREE.MeshStandardMaterial | undefined;
        return Boolean(std && (std.name?.startsWith('aerial_') || std.map));
      });
      if (!hasAerial) return;

      const pos = mesh.geometry?.attributes?.position as THREE.BufferAttribute | undefined;
      if (!pos) return;
      for (let i = 0; i < pos.count; i++) {
        const vx = pos.getX(i);
        const vy = pos.getY(i);
        const vz = pos.getZ(i);
        const ix = Math.floor(((vx - this.gridMin) / this.gridSpan) * n);
        const iz = Math.floor(((vz - this.gridMin) / this.gridSpan) * n);
        if (ix >= 0 && ix < n && iz >= 0 && iz < n) {
          const idx = iz * n + ix;
          if (vy < grid[idx]) {
            grid[idx] = vy;
          }
        }
      }
    });

    for (let i = 0; i < grid.length; i++) {
      const val = grid[i];
      grid[i] = Number.isFinite(val) ? Math.max(-5, Math.min(25, val)) : 0;
    }
    this.terrainHeightGrid = grid;
  }

  public getGroundElevationAt(worldX: number, worldZ: number): number {
    if (!this.terrainHeightGrid || !this.mapAnchorXZ) return 0;
    const lx = worldX - this.mapAnchorXZ.x;
    const lz = worldZ - this.mapAnchorXZ.z;
    const maxCoord = this.gridMin + this.gridSpan;
    if (lx < this.gridMin || lx > maxCoord || lz < this.gridMin || lz > maxCoord) {
      return 0;
    }
    const n = this.gridSize;
    const ix = Math.max(0, Math.min(n - 1, Math.floor(((lx - this.gridMin) / this.gridSpan) * n)));
    const iz = Math.max(0, Math.min(n - 1, Math.floor(((lz - this.gridMin) / this.gridSpan) * n)));
    return this.terrainHeightGrid[iz * n + ix];
  }

  public setTheme(theme: MapVisualTheme): void {
    if (this.theme === theme) return;
    this.theme = theme;
    this.rootGroup.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (Array.isArray(mesh.material)) {
        mesh.material.forEach((m) => applyMaterialTheme(m, theme, this.maxAnisotropy));
      } else if (mesh.material) {
        applyMaterialTheme(mesh.material, theme, this.maxAnisotropy);
      }
    });
  }

  public update(camera: THREE.Camera, focusTarget: THREE.Vector3, nowMs: number): void {
    if (this.disposed || !this.manifest || !this.overviewGroup) return;
    if (nowMs - this.lastUpdateMs < 180) return;
    this.lastUpdateMs = nowMs;

    const focusDist = camera.position.distanceTo(focusTarget);
    const isHighAltitudeOverview = camera.position.y > this.maxOverviewCamY && focusDist > 1500;

    // Score all eligible cells by closest distance to camera or focusTarget
    const eligibleIds = new Set<string>();
    if (!isHighAltitudeOverview) {
      const scored: Array<{ cell: RuntimeCell; dist: number }> = [];
      for (const cell of this.cells) {
        const distCam = camera.position.distanceTo(cell.worldCenter);
        const distFocus = focusTarget.distanceTo(cell.worldCenter);
        const isEligible =
          distCam <= this.camNearRadius ||
          (focusDist <= 1400 && distFocus <= this.focusNearRadius);
        if (isEligible) {
          scored.push({ cell, dist: Math.min(distCam, distFocus) });
        }
      }
      scored.sort((a, b) => a.dist - b.dist);
      for (let i = 0; i < Math.min(this.maxActiveHighCells, scored.length); i++) {
        eligibleIds.add(scored[i].cell.manifest.id);
      }
    }

    let anyChanged = false;
    const candidates: Array<{ cell: RuntimeCell; dist: number }> = [];

    for (const cell of this.cells) {
      const shouldBeHigh = eligibleIds.has(cell.manifest.id);
      const dist = Math.min(
        camera.position.distanceTo(cell.worldCenter),
        focusTarget.distanceTo(cell.worldCenter)
      );

      if (shouldBeHigh) {
        cell.lastUsedMs = nowMs;
      }

      if (cell.wantHigh !== shouldBeHigh) {
        cell.wantHigh = shouldBeHigh;
        anyChanged = true;
      }

      if (shouldBeHigh) {
        if (cell.state === 'loaded' && cell.highGroup) {
          if (!cell.highGroup.visible) {
            cell.highGroup.visible = true;
            if (cell.overviewNode) cell.overviewNode.visible = false;
            anyChanged = true;
          }
        } else if (cell.state === 'idle') {
          candidates.push({ cell, dist });
        }
      } else if (cell.highGroup && cell.highGroup.visible) {
        cell.highGroup.visible = false;
        if (cell.overviewNode) cell.overviewNode.visible = true;
        anyChanged = true;
      }
    }

    if (candidates.length > 0 && this.activeLoads < this.maxConcurrentLoads) {
      candidates.sort((a, b) => a.dist - b.dist);
      for (const item of candidates) {
        if (this.activeLoads >= this.maxConcurrentLoads) break;
        this.loadHighChunk(item.cell, nowMs);
        anyChanged = true;
      }
    }

    if (this.evictOldestIfNeeded()) {
      anyChanged = true;
    }

    if (anyChanged) {
      this.emitStats();
    }
  }

  private evictOldestIfNeeded(): boolean {
    const loaded = this.cells.filter((c) => c.state === 'loaded' && c.highGroup);
    if (loaded.length <= this.maxCachedHighCells) return false;

    const evictable = loaded
      .filter((c) => !c.wantHigh)
      .sort((a, b) => a.lastUsedMs - b.lastUsedMs);

    let evicted = false;
    let remaining = loaded.length;
    for (const cell of evictable) {
      if (remaining <= this.maxCachedHighCells) break;
      if (cell.highGroup) {
        this.rootGroup.remove(cell.highGroup);
        this.disposeObject(cell.highGroup);
        cell.highGroup = null;
      }
      if (cell.overviewNode) {
        cell.overviewNode.visible = true;
      }
      cell.state = 'idle';
      remaining--;
      evicted = true;
    }
    return evicted;
  }

  private loadHighChunk(cell: RuntimeCell, nowMs: number): void {
    if (cell.state !== 'idle' || this.disposed) return;
    cell.state = 'loading';
    cell.lastUsedMs = nowMs;
    this.activeLoads++;

    this.loader
      .loadAsync(`${this.baseUrl}/${cell.manifest.file}`)
      .then((gltf) => {
        this.activeLoads = Math.max(0, this.activeLoads - 1);
        if (this.disposed) {
          this.disposeObject(gltf.scene);
          return;
        }
        this.styleLoadedScene(gltf.scene);
        cell.highGroup = gltf.scene;
        cell.state = 'loaded';
        gltf.scene.visible = cell.wantHigh;
        this.rootGroup.add(gltf.scene);

        if (cell.wantHigh && cell.overviewNode) {
          cell.overviewNode.visible = false;
        }
        this.evictOldestIfNeeded();
        this.emitStats();
      })
      .catch((err) => {
        this.activeLoads = Math.max(0, this.activeLoads - 1);
        cell.state = 'error';
        console.warn(`[DaNangLodMapStreamer] Failed chunk ${cell.manifest.id}:`, err);
        this.emitStats();
      });
  }

  private styleLoadedScene(sceneRoot: THREE.Object3D): void {
    sceneRoot.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      if (Array.isArray(mesh.material)) {
        mesh.material.forEach((m) => applyMaterialTheme(m, this.theme, this.maxAnisotropy));
      } else if (mesh.material) {
        applyMaterialTheme(mesh.material, this.theme, this.maxAnisotropy);
      }
    });
  }

  private emitStats(): void {
    if (!this.onStatsChange) return;
    const totalCells = this.cells.length;
    const activeHighCells = this.cells.filter((c) => c.highGroup?.visible).length;
    const cachedHighCells = this.cells.filter((c) => c.state === 'loaded').length;
    const ready = Boolean(this.overviewGroup);

    let modeLabel = 'Đang tải bản đồ 3D...';
    if (ready) {
      if (activeHighCells > 0) {
        modeLabel = `Cận cảnh HD (${activeHighCells}/${totalCells} ô)`;
      } else {
        modeLabel = 'Toàn cảnh nhẹ (LOD)';
      }
    }

    const sig = `${ready}-${this.activeLoads}-${activeHighCells}-${cachedHighCells}-${totalCells}`;
    if (sig === this.lastStatsSignature) return;
    this.lastStatsSignature = sig;

    this.onStatsChange({
      ready,
      loadingCount: this.activeLoads,
      activeHighCells,
      cachedHighCells,
      totalCells,
      modeLabel,
    });
  }

  private disposeObject(root: THREE.Object3D): void {
    const geos = new Set<THREE.BufferGeometry>();
    const mats = new Set<THREE.Material>();
    const texs = new Set<THREE.Texture>();
    root.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (m.geometry) geos.add(m.geometry);
      const mat = m.material;
      if (Array.isArray(mat)) {
        mat.forEach((x) => {
          mats.add(x);
          const std = x as THREE.MeshStandardMaterial;
          if (std.map) texs.add(std.map);
        });
      } else if (mat) {
        mats.add(mat);
        const std = mat as THREE.MeshStandardMaterial;
        if (std.map) texs.add(std.map);
      }
    });
    geos.forEach((g) => g.dispose());
    texs.forEach((t) => t.dispose());
    mats.forEach((m) => m.dispose());
  }

  public dispose(): void {
    this.disposed = true;
    this.disposeObject(this.rootGroup);
  }
}
