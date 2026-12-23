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
  boundsLocal?: {
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
  };
  boundsWgs84?: {
    latMin: number;
    latMax: number;
    lonMin: number;
    lonMax: number;
  };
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

function attachArchitecturalFacadeShader(
  std: THREE.MeshStandardMaterial,
  theme: MapVisualTheme
): void {
  const themeVal = theme === 'DAYLIGHT' ? 1.0 : 0.0;
  if (std.userData.facadeUniforms) {
    (std.userData.facadeUniforms as { uFacadeTheme: { value: number } }).uFacadeTheme.value =
      themeVal;
    return;
  }

  const facadeUniforms = { uFacadeTheme: { value: themeVal } };
  std.userData.facadeUniforms = facadeUniforms;
  std.customProgramCacheKey = () => 'danang_architectural_facade_v1';

  std.onBeforeCompile = (shader) => {
    shader.uniforms.uFacadeTheme = facadeUniforms.uFacadeTheme;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vFacadeWorldPos;
varying vec3 vFacadeWorldNormal;`
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vec4 facadeWp = modelMatrix * vec4(transformed, 1.0);
vFacadeWorldPos = facadeWp.xyz;
vFacadeWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uFacadeTheme;
varying vec3 vFacadeWorldPos;
varying vec3 vFacadeWorldNormal;`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
{
  vec3 wn = normalize(vFacadeWorldNormal);
  float isWall = 1.0 - smoothstep(0.35, 0.65, abs(wn.y));
  if (isWall > 0.01) {
    float wallU = abs(wn.x) > abs(wn.z) ? vFacadeWorldPos.z : vFacadeWorldPos.x;
    float wallV = vFacadeWorldPos.y;

    float bayW = 2.3;
    float floorH = 3.3;
    vec2 grid = vec2(wallU / bayW, wallV / floorH);
    vec2 cellId = floor(grid);
    vec2 f = fract(grid);

    // Anti-alias smoothly with distance so far buildings never shimmer or moire
    float aa = clamp(1.0 - max(fwidth(grid.x), fwidth(grid.y)) * 1.4, 0.0, 1.0);

    // Subtle pseudo-random hash per bay/floor for natural architectural variation
    float h = fract(sin(dot(cellId, vec2(127.1, 311.7))) * 43758.5453);

    // Window pane mask inside each 2.3m x 3.3m bay (skipping lower 2.6m base plinth)
    float winX = smoothstep(0.16, 0.24, f.x) * (1.0 - smoothstep(0.76, 0.84, f.x));
    float winY = smoothstep(0.24, 0.32, f.y) * (1.0 - smoothstep(0.78, 0.86, f.y));
    float aboveBase = smoothstep(2.6, 3.6, wallV);
    float winMask = winX * winY * aboveBase * aa * isWall;

    // Subtle floor slab ledge darkening every 3.3m
    float ledgeLine = (1.0 - smoothstep(0.0, 0.09, f.y)) * aboveBase * aa * isWall;

    // Gentle vertical ambient occlusion near street level
    float ao = mix(0.84, 1.0, smoothstep(0.0, 14.0, wallV));

    if (uFacadeTheme > 0.5) {
      // Bright MapSpace-inspired ivory/cream pastel wall tone
      vec3 pastelWall = mix(diffuseColor.rgb, vec3(0.91, 0.92, 0.90), 0.50);
      pastelWall *= mix(1.0, 0.90, ledgeLine) * ao;

      // Soft blue-slate architectural glass with sky reflection gradient & subtle variation
      vec3 glassCol = vec3(0.34, 0.50, 0.62) * mix(0.86, 1.16, f.y) * mix(0.88, 1.10, h);
      diffuseColor.rgb = mix(diffuseColor.rgb, mix(pastelWall, glassCol, winMask * 0.82), isWall);
    } else {
      // Sleek dark tactical facade with ~25% softly lit night office windows
      vec3 darkWall = diffuseColor.rgb * mix(1.0, 0.82, ledgeLine) * ao;
      float isLit = step(0.75, h);
      vec3 litTint = mix(vec3(0.95, 0.76, 0.42), vec3(0.45, 0.78, 0.96), step(0.88, h));
      vec3 darkGlass = mix(vec3(0.08, 0.13, 0.20), litTint, isLit * 0.68);
      diffuseColor.rgb = mix(diffuseColor.rgb, mix(darkWall, darkGlass, winMask * 0.85), isWall);
    }
  }
}`
      );
  };
  std.needsUpdate = true;
}

function applyMaterialTheme(mat: THREE.Material, theme: MapVisualTheme, maxAnisotropy: number): void {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std || !std.isMeshStandardMaterial) return;

  if (!std.userData.origColor) {
    std.userData.origColor = std.color.clone();
  }

  const name = std.name || '';
  const nameLower = name.toLowerCase();
  const isFeatured = nameLower.includes('palettematerial');
  const isAerial =
    isFeatured ||
    nameLower.startsWith('aerial_') ||
    nameLower.includes('projected aerial image') ||
    Boolean(std.map);
  const isCauRong = name === 'landmark_cau_rong';
  const isBuildingWall = !isAerial && !isFeatured && !isCauRong && !nameLower.startsWith('roof');

  if (std.map) {
    std.map.colorSpace = THREE.SRGBColorSpace;
    std.map.anisotropy = maxAnisotropy;
    std.map.needsUpdate = true;
  }

  if (theme === 'DARK_TACTICAL') {
    if (isFeatured) {
      std.color.set('#cbd5e1');
      std.emissive.set('#0f172a');
      std.emissiveIntensity = 0.12;
      std.roughness = 0.8;
      std.metalness = 0.08;
    } else if (isAerial) {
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
    if (isFeatured) {
      std.color.set('#ffffff');
      std.emissive.setHex(0x000000);
      std.emissiveIntensity = 0;
      std.roughness = 0.78;
      std.metalness = 0.04;
    } else if (isAerial) {
      std.color.set('#ffffff');
      std.roughness = 0.92;
      std.metalness = 0.0;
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
      std.roughness = 0.78;
      std.metalness = 0.04;
    }
  }

  if (isBuildingWall) {
    attachArchitecturalFacadeShader(std, theme);
  }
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

  // Camera-aware far/near LOD thresholds across the unified ~40 km² HD Da Nang map (~78 cells)
  private readonly maxOverviewCamY = 1450;
  private readonly maxOverviewFocusDist = 2300;
  private readonly camNearRadius = 1750;
  private readonly focusNearRadius = 1250;
  private readonly hysteresisMargin = 220;
  private readonly forwardPriorityBonus = 360;
  private readonly maxActiveHighCells = 14;
  private readonly maxConcurrentLoads = 4;
  private readonly maxCachedHighCells = 24;

  private readonly gridSize = 96;
  private gridMinX = -2600;
  private gridSpanX = 5200;
  private gridMinZ = -4800;
  private gridSpanZ = 9600;
  private terrainHeightGrid: Float32Array | null = null;
  private mapAnchorXZ: { x: number; z: number } | null = null;
  private readonly camForward = new THREE.Vector3();
  private readonly toCellDir = new THREE.Vector3();

  constructor(options: {
    baseUrl?: string;
    maxAnisotropy?: number;
    initialTheme?: MapVisualTheme;
    onStatsChange?: (stats: LodMapStats) => void;
  }) {
    this.baseUrl = options.baseUrl ?? '/models/danang_map';
    this.maxAnisotropy = Math.min(16, options.maxAnisotropy ?? 8);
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

      // Dynamic elevation grid bounds covering full unified ~40 km² footprint
      if (manifest.boundsLocal) {
        this.gridMinX = manifest.boundsLocal.minX;
        this.gridSpanX = Math.max(100, manifest.boundsLocal.maxX - manifest.boundsLocal.minX);
        this.gridMinZ = manifest.boundsLocal.minZ;
        this.gridSpanZ = Math.max(100, manifest.boundsLocal.maxZ - manifest.boundsLocal.minZ);
      } else if (manifest.cells.length > 0) {
        const minX = Math.min(...manifest.cells.map((c) => c.boundsMin[0]));
        const maxX = Math.max(...manifest.cells.map((c) => c.boundsMax[0]));
        const minZ = Math.min(...manifest.cells.map((c) => c.boundsMin[2]));
        const maxZ = Math.max(...manifest.cells.map((c) => c.boundsMax[2]));
        this.gridMinX = minX;
        this.gridSpanX = Math.max(100, maxX - minX);
        this.gridMinZ = minZ;
        this.gridSpanZ = Math.max(100, maxZ - minZ);
      }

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
      const nrm = mesh.geometry?.attributes?.normal as THREE.BufferAttribute | undefined;
      if (!pos) return;
      for (let i = 0; i < pos.count; i++) {
        // Ignore vertical edge-skirt vertices so terrain height stays accurate
        if (nrm && Math.abs(nrm.getY(i)) < 0.5) continue;
        const vx = pos.getX(i);
        const vy = pos.getY(i);
        const vz = pos.getZ(i);
        if (vy < -2.0) continue;
        const ix = Math.floor(((vx - this.gridMinX) / this.gridSpanX) * n);
        const iz = Math.floor(((vz - this.gridMinZ) / this.gridSpanZ) * n);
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
    if (
      lx < this.gridMinX ||
      lx > this.gridMinX + this.gridSpanX ||
      lz < this.gridMinZ ||
      lz > this.gridMinZ + this.gridSpanZ
    ) {
      return 0;
    }
    const n = this.gridSize;
    const ix = Math.max(0, Math.min(n - 1, Math.floor(((lx - this.gridMinX) / this.gridSpanX) * n)));
    const iz = Math.max(0, Math.min(n - 1, Math.floor(((lz - this.gridMinZ) / this.gridSpanZ) * n)));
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
    const isHighAltitudeOverview =
      camera.position.y > this.maxOverviewCamY && focusDist > this.maxOverviewFocusDist;

    camera.getWorldDirection(this.camForward);

    // Score all eligible cells with hysteresis + forward-direction priority, caching distances once per cell
    const eligibleIds = new Set<string>();
    const cellDistCache = new Map<string, number>();
    if (!isHighAltitudeOverview) {
      const scored: Array<{ cell: RuntimeCell; dist: number; prioDist: number }> = [];
      for (const cell of this.cells) {
        const distCam = camera.position.distanceTo(cell.worldCenter);
        const distFocus = focusTarget.distanceTo(cell.worldCenter);
        const baseDist = Math.min(distCam, distFocus);
        cellDistCache.set(cell.manifest.id, baseDist);
        const margin = cell.wantHigh ? this.hysteresisMargin : 0;
        const isEligible =
          distCam <= this.camNearRadius + margin ||
          (focusDist <= 1850 && distFocus <= this.focusNearRadius + margin);
        if (isEligible) {
          this.toCellDir.copy(cell.worldCenter).sub(camera.position).normalize();
          const inFrontBonus =
            this.toCellDir.dot(this.camForward) > 0.35 ? this.forwardPriorityBonus : 0;
          scored.push({ cell, dist: baseDist, prioDist: baseDist - inFrontBonus });
        }
      }
      scored.sort((a, b) => a.prioDist - b.prioDist);
      for (let i = 0; i < Math.min(this.maxActiveHighCells, scored.length); i++) {
        eligibleIds.add(scored[i].cell.manifest.id);
      }
    }

    let anyChanged = false;
    const candidates: Array<{ cell: RuntimeCell; dist: number }> = [];

    for (const cell of this.cells) {
      const shouldBeHigh = eligibleIds.has(cell.manifest.id);
      const dist = cellDistCache.get(cell.manifest.id) ?? Infinity;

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
      if (mesh.geometry && !mesh.geometry.boundingBox) {
        mesh.geometry.computeBoundingBox();
      }
      const maxY = mesh.geometry?.boundingBox?.max.y ?? 0;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const isFlatGround = mats.every((m) => {
        const mn = (m?.name || '').toLowerCase();
        return (
          mn.startsWith('aerial_ov_') ||
          ((mn.startsWith('aerial_') || mn.includes('projected aerial image')) && maxY <= 12)
        );
      });
      mesh.castShadow = !isFlatGround && maxY > 4;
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
        modeLabel = 'Toàn cảnh nhẹ (40 km² LOD)';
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
