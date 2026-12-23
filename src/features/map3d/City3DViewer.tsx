import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { useMonitoringStore } from '../../stores/useMonitoringStore';
import { useTacticalStore } from '../../stores/useTacticalStore';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Compass,
  Copy,
  Crosshair,
  Eye,
  Layers,
  MapPin,
  Moon,
  Navigation,
  Search,
  Sun,
  X,
} from 'lucide-react';
import {
  ArticulatedUavHandle,
  buildArticulatedUav,
  buildDaNangCityEnvironment,
  createAddressPillSprite,
  createOrUpdateLabelSprite,
  threeToWgs84,
  wgs84ToThree,
} from './threeBuilders';
import { DaNangLodMapStreamer, LodMapStats, MapVisualTheme } from './lodMapStreamer';
import { clampCameraAndTarget } from './cameraConstraints';
import {
  CATEGORY_META,
  DaNangAddressDataset,
  DaNangPlaceEntry,
  ResolvedAddressResult,
  isWithinDaNang20km2,
  loadDaNangAddressDataset,
  normalizeVietnamese,
  reverseGeocodeLocal,
  reverseGeocodeOnline,
  searchDaNangPlaces,
  searchDaNangPlacesOnline,
} from '../../services/map/daNangAddressService';
import { haversineDistanceMeters } from '../../utils/coordinates';
import { UAVType } from '../../types/telemetry';
import { ObservedUAVState } from '../../types/monitoring';
import { predictForwardPath } from '../../services/prediction/TrajectoryPredictor';
import {
  interpolatePlannedPositionAt,
  sampleFlightPlanTrajectory,
} from '../../services/trajectory/FlightPlanTimeline';

interface UavRuntimeEntry {
  uavId: string;
  uavType: UAVType | undefined;
  handle: ArticulatedUavHandle;
  targetPos: THREE.Vector3;
  visualPos: THREE.Vector3;
  targetYawRad: number;
  visualYawRad: number;
  labelSprite: THREE.Sprite;
  labelCacheKey: string;
  dropLine: THREE.Line;
  groundRing: THREE.Mesh;
  trailLine: THREE.Line;
  predictionLine: THREE.Line;
}

function getStatusHex(uav: ObservedUAVState, isConflicting: boolean): string {
  if (isConflicting) return '#ef4444';
  if (uav.plan_deviation && !uav.plan_deviation.within_corridor) return '#f97316';
  if (uav.data_quality.freshness === 'STALE' || uav.data_quality.freshness === 'LOST') return '#ef4444';
  if (uav.data_quality.freshness === 'DEGRADED') return '#eab308';
  return '#22d3ee';
}

function getAltitudeTier(altM: number): string {
  if (altM < 85) return 'T1';
  if (altM <= 130) return 'T2';
  return 'T3';
}

function shortestAngleLerp(current: number, target: number, t: number): number {
  let diff = ((target - current + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return current + diff * t;
}

function resolveUavWorldPos(
  lat: number,
  lon: number,
  altM: number,
  altRef: string | undefined,
  getGroundY: (x: number, z: number) => number
): THREE.Vector3 {
  const p = wgs84ToThree(lat, lon, altM);
  const groundY = getGroundY(p.x, p.z);
  p.y = altRef === 'AGL' ? groundY + Math.max(0.8, altM) : Math.max(groundY + 0.8, altM);
  return p;
}

function disposeThreeObject(obj: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  obj.traverse((node) => {
    const renderObj = node as THREE.Mesh;
    if (renderObj.geometry) geometries.add(renderObj.geometry);
    const mat = renderObj.material;
    if (Array.isArray(mat)) {
      mat.forEach((m) => materials.add(m));
    } else if (mat) {
      materials.add(mat);
    }
  });
  geometries.forEach((g) => g.dispose());
  materials.forEach((m) => {
    const sm = m as THREE.SpriteMaterial;
    sm.map?.dispose();
    m.dispose();
  });
}

function clearThreeGroup(group: THREE.Group): void {
  while (group.children.length > 0) {
    const child = group.children[0];
    group.remove(child);
    disposeThreeObject(child);
  }
}

export const City3DViewer: React.FC = () => {
  const containerRef = useRef<HTMLDivElement>(null);

  const [hudExpanded, setHudExpanded] = useState(true);
  const [controlsOpen, setControlsOpen] = useState(true);
  const [followSelected, setFollowSelected] = useState(false);
  const [uavScaleMode, setUavScaleMode] = useState<'ADAPTIVE_REAL' | 'HERO'>('ADAPTIVE_REAL');
  const [mapTheme, setMapTheme] = useState<MapVisualTheme>('DAYLIGHT');
  const [lodStats, setLodStats] = useState<LodMapStats | null>(null);
  const [showAddressLabels, setShowAddressLabels] = useState(true);
  const [addressDataset, setAddressDataset] = useState<DaNangAddressDataset | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchResults, setSearchResults] = useState<DaNangPlaceEntry[]>([]);
  const [onlineSearching, setOnlineSearching] = useState(false);
  const [pickedAddress, setPickedAddress] = useState<
    (ResolvedAddressResult & { elevationM: number }) | null
  >(null);
  const [routePointA, setRoutePointA] = useState<
    (ResolvedAddressResult & { elevationM: number }) | null
  >(null);
  const [routePointB, setRoutePointB] = useState<
    (ResolvedAddressResult & { elevationM: number }) | null
  >(null);
  const [copiedTag, setCopiedTag] = useState<'single' | 'route' | null>(null);

  const {
    mode,
    connectionStatus,
    uavStates,
    selectedUavId,
    selectedPlanId,
    flightPlans,
    restrictedZones,
    showZones,
    showPlans,
    showPlannedGhosts,
    showTrails,
    showPredictions,
    show3DCity,
    leftPanelOpen,
    inspectTimeUtc,
    sampleIntervalSec,
    simClockIso,
    wallClockIso,
    cameraTarget,
    selectUav,
    focusUav,
  } = useMonitoringStore();

  const { conflicts, previewedOption, tacticalPanelOpen } = useTacticalStore();

  // Live refs accessible inside rAF without re-initializing WebGL
  const followRef = useRef(followSelected);
  const uavScaleModeRef = useRef<'ADAPTIVE_REAL' | 'HERO'>(uavScaleMode);
  const selectedIdRef = useRef(selectedUavId);
  const uavStatesRef = useRef(uavStates);
  const mapThemeRef = useRef<MapVisualTheme>(mapTheme);
  const showAddressLabelsRef = useRef(showAddressLabels);
  const addressDatasetRef = useRef<DaNangAddressDataset | null>(null);
  const pickRequestIdRef = useRef(0);
  const searchContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    followRef.current = followSelected;
    uavScaleModeRef.current = uavScaleMode;
    selectedIdRef.current = selectedUavId;
    uavStatesRef.current = uavStates;
    showAddressLabelsRef.current = showAddressLabels;
    addressDatasetRef.current = addressDataset;
  }, [followSelected, uavScaleMode, selectedUavId, uavStates, showAddressLabels, addressDataset]);

  const sceneRef = useRef<THREE.Scene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const hemiLightRef = useRef<THREE.HemisphereLight | null>(null);
  const sunLightRef = useRef<THREE.DirectionalLight | null>(null);
  const lodStreamerRef = useRef<DaNangLodMapStreamer | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const cityGroupRef = useRef<THREE.Group | null>(null);
  const zonesGroupRef = useRef<THREE.Group | null>(null);
  const plansGroupRef = useRef<THREE.Group | null>(null);
  const plannedGhostsGroupRef = useRef<THREE.Group | null>(null);
  const tacticalGroupRef = useRef<THREE.Group | null>(null);
  const uavLayerGroupRef = useRef<THREE.Group | null>(null);
  const addressLabelsGroupRef = useRef<THREE.Group | null>(null);
  const pickedPinGroupRef = useRef<THREE.Group | null>(null);
  const addressSpritesRef = useRef<
    Array<{ sprite: THREE.Sprite; entry: DaNangPlaceEntry; worldPos: THREE.Vector3 }>
  >([]);
  const uavMapRef = useRef<Map<string, UavRuntimeEntry>>(new Map());

  const flyCameraPreset = (pos: THREE.Vector3, target: THREE.Vector3) => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;
    setFollowSelected(false);
    cam.position.copy(pos);
    ctrl.target.copy(target);
    const getGroundY = (x: number, z: number) =>
      lodStreamerRef.current?.getGroundElevationAt(x, z) ?? 0;
    clampCameraAndTarget(cam.position, ctrl.target, getGroundY);
    ctrl.update();
  };

  const applySceneTheme = (theme: MapVisualTheme) => {
    const scene = sceneRef.current;
    const renderer = rendererRef.current;
    const hemi = hemiLightRef.current;
    const sun = sunLightRef.current;
    if (!scene || !renderer || !hemi || !sun) return;

    if (theme === 'DARK_TACTICAL') {
      scene.background = new THREE.Color('#07101f');
      scene.fog = new THREE.FogExp2('#07101f', 0.00012);
      hemi.color.set('#93c5fd');
      hemi.groundColor.set('#0f172a');
      hemi.intensity = 0.95;
      sun.color.set('#f8fafc');
      sun.intensity = 1.65;
      renderer.toneMappingExposure = 1.15;
    } else {
      scene.background = new THREE.Color('#b8daf5');
      scene.fog = new THREE.FogExp2('#c8e4f8', 0.000028);
      hemi.color.set('#f8fafc');
      hemi.groundColor.set('#64748b');
      hemi.intensity = 0.85;
      sun.color.set('#fffbeb');
      sun.intensity = 1.95;
      renderer.toneMappingExposure = 1.04;
    }

    const cityGroup = cityGroupRef.current;
    if (cityGroup) {
      cityGroup.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        const mat = mesh.material as THREE.MeshStandardMaterial;
        if (!mat || !mat.isMeshStandardMaterial) return;
        if (mesh.name === 'OUTER_GROUND') {
          mat.map =
            ((theme === 'DAYLIGHT'
              ? mesh.userData.daylightMap
              : mesh.userData.darkMap) as THREE.Texture | undefined) ?? null;
          mat.color.set('#ffffff');
          mat.roughness = theme === 'DAYLIGHT' ? 0.98 : 0.92;
          mat.metalness = theme === 'DAYLIGHT' ? 0.0 : 0.08;
          mat.needsUpdate = true;
        } else if (mesh.name === 'OUTER_SEA' || mesh.name === 'OUTER_BAY') {
          mat.color.set(theme === 'DAYLIGHT' ? '#1d6f96' : '#072a46');
          mat.needsUpdate = true;
        } else if (mesh.name === 'OUTER_BEACH') {
          mat.color.set(theme === 'DAYLIGHT' ? '#c9b896' : '#42392b');
          mat.needsUpdate = true;
        } else if (mesh.name === 'OUTER_RIVER') {
          mat.color.set(theme === 'DAYLIGHT' ? '#255c72' : '#0a3a5c');
          mat.emissiveIntensity = theme === 'DAYLIGHT' ? 0.05 : 0.35;
          mat.needsUpdate = true;
        } else if (mesh.name === 'OUTER_AIRPORT') {
          mat.color.set(theme === 'DAYLIGHT' ? '#64748b' : '#141d2e');
          mat.needsUpdate = true;
        } else if (mesh.name === 'OUTER_RUNWAY') {
          mat.color.set(theme === 'DAYLIGHT' ? '#334155' : '#1f2937');
          mat.needsUpdate = true;
        } else if (mesh.name === 'OUTER_ROAD') {
          mat.color.set(theme === 'DAYLIGHT' ? '#525e6d' : '#172235');
          mat.needsUpdate = true;
        }
      });
    }
  };

  // 1. Mount Three.js Scene, Lighting, Da Nang 3D Urban Environment & Animation Loop
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = container.clientWidth || 1024;
    const height = container.clientHeight || 640;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#07101f');
    scene.fog = new THREE.FogExp2('#07101f', 0.00012);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(50, width / height, 3, 24000);
    // Low oblique urban showcase angle right above Dragon Bridge & Han River (inside 40 km² HD LOD)
    camera.position.set(-480, 310, 580);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      logarithmicDepthBuffer: true,
    });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.screenSpacePanning = false;
    controls.minPolarAngle = 0.08;
    controls.maxPolarAngle = Math.PI / 2 - 0.06;
    controls.minDistance = 12;
    controls.maxDistance = 9500;
    controls.target.set(90, 55, -260);
    controls.update();
    controlsRef.current = controls;

    // Atmospheric Lighting
    const hemi = new THREE.HemisphereLight('#93c5fd', '#0f172a', 0.95);
    scene.add(hemi);
    hemiLightRef.current = hemi;

    const sun = new THREE.DirectionalLight('#fffbeb', 1.95);
    sun.position.set(750, 1250, 520);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 100;
    sun.shadow.camera.far = 4200;
    const d = 1100;
    sun.shadow.camera.left = -d;
    sun.shadow.camera.right = d;
    sun.shadow.camera.top = d;
    sun.shadow.camera.bottom = -d;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.6;
    scene.add(sun);
    scene.add(sun.target);
    sunLightRef.current = sun;

    const rimLight = new THREE.DirectionalLight('#38bdf8', 0.5);
    rimLight.position.set(-1400, 700, -1100);
    scene.add(rimLight);

    // Build Da Nang Urban 3D Environment + Real MapSpace LOD Streamer
    const cityGroup = buildDaNangCityEnvironment();
    const lodStreamer = new DaNangLodMapStreamer({
      maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
      initialTheme: mapThemeRef.current,
      onStatsChange: (stats) => setLodStats(stats),
    });
    cityGroup.add(lodStreamer.rootGroup);
    lodStreamerRef.current = lodStreamer;
    void lodStreamer.init();

    scene.add(cityGroup);
    cityGroupRef.current = cityGroup;
    applySceneTheme(mapThemeRef.current);

    const zonesGroup = new THREE.Group();
    const plansGroup = new THREE.Group();
    const plannedGhostsGroup = new THREE.Group();
    const tacticalGroup = new THREE.Group();
    const uavLayerGroup = new THREE.Group();
    const addressLabelsGroup = new THREE.Group();
    const pickedPinGroup = new THREE.Group();
    scene.add(
      zonesGroup,
      plansGroup,
      plannedGhostsGroup,
      tacticalGroup,
      uavLayerGroup,
      addressLabelsGroup,
      pickedPinGroup
    );
    zonesGroupRef.current = zonesGroup;
    plansGroupRef.current = plansGroup;
    plannedGhostsGroupRef.current = plannedGhostsGroup;
    tacticalGroupRef.current = tacticalGroup;
    uavLayerGroupRef.current = uavLayerGroup;
    addressLabelsGroupRef.current = addressLabelsGroup;
    pickedPinGroupRef.current = pickedPinGroup;

    // ResizeObserver handles sidebar open/close cleanly
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(1, entry.contentRect.width);
        const h = Math.max(1, entry.contentRect.height);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    });
    resizeObserver.observe(container);

    // Click picking on 3D UAVs (ignore orbit drags)
    const raycaster = new THREE.Raycaster();
    let pointerDownPos = { x: 0, y: 0 };

    const onPointerDown = (ev: PointerEvent) => {
      pointerDownPos = { x: ev.clientX, y: ev.clientY };
      // Right-click or middle-click manual pan disengages UAV follow cleanly
      if ((ev.button === 2 || ev.button === 1) && followRef.current) {
        setFollowSelected(false);
      }
    };
    const onPointerUp = (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      const moved = Math.hypot(ev.clientX - pointerDownPos.x, ev.clientY - pointerDownPos.y);
      if (moved > 5) return;

      const rect = renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((ev.clientX - rect.left) / rect.width) * 2 - 1,
        -((ev.clientY - rect.top) / rect.height) * 2 + 1
      );
      raycaster.setFromCamera(ndc, camera);
      const hits = raycaster.intersectObjects(uavLayerGroup.children, true);
      for (const hit of hits) {
        const uavId = hit.object.userData?.uavId;
        if (typeof uavId === 'string') {
          selectUav(uavId);
          return;
        }
      }

      // Click anywhere on the 40 km² real 3D map to resolve real-world OSM address
      let hitPoint: THREE.Vector3 | null = null;
      const mapHits = raycaster.intersectObjects(lodStreamer.rootGroup.children, true);
      if (mapHits.length > 0) {
        hitPoint = mapHits[0].point.clone();
      } else {
        const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        const fallbackPt = new THREE.Vector3();
        if (raycaster.ray.intersectPlane(groundPlane, fallbackPt)) {
          hitPoint = fallbackPt;
        }
      }
      if (!hitPoint) return;

      const wgs = threeToWgs84(hitPoint.x, hitPoint.y, hitPoint.z);
      if (!isWithinDaNang20km2(wgs.latitude, wgs.longitude)) return;

      const groundY = lodStreamer.getGroundElevationAt(hitPoint.x, hitPoint.z);
      const elevM = Math.max(0, Math.round(Math.max(hitPoint.y, groundY)));
      const reqId = ++pickRequestIdRef.current;

      const ds = addressDatasetRef.current;
      const localRes: ResolvedAddressResult = ds
        ? reverseGeocodeLocal(ds, wgs.latitude, wgs.longitude)
        : {
            title: 'Khu vực 40 km² Đà Nẵng',
            subtitle: 'Đang tải danh mục địa chỉ thực...',
            lat: wgs.latitude,
            lon: wgs.longitude,
            source: 'OSM_LOCAL',
          };

      setPickedAddress({ ...localRes, elevationM: elevM });
      setSearchOpen(false);

      void reverseGeocodeOnline(wgs.latitude, wgs.longitude).then((liveRes) => {
        if (!liveRes || pickRequestIdRef.current !== reqId) return;
        setPickedAddress({ ...liveRes, elevationM: elevM });
      });
    };
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    // Smooth 60fps Animation Loop
    let rafId = 0;
    let lastTime = performance.now();
    let lastLabelUpdateMs = 0;
    const prevFollowPos = new THREE.Vector3();
    const tmpFollowDelta = new THREE.Vector3();
    let hasPrevFollow = false;

    const animate = (now: number) => {
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(0.1, (now - lastTime) / 1000);
      lastTime = now;
      const pulse = 0.5 + 0.5 * Math.sin(now * 0.006);

      uavMapRef.current.forEach((entry) => {
        const alpha = 1 - Math.exp(-dt * 5.5);
        entry.visualPos.lerp(entry.targetPos, alpha);
        entry.visualYawRad = shortestAngleLerp(entry.visualYawRad, entry.targetYawRad, alpha);

        entry.handle.root.position.copy(entry.visualPos);
        entry.handle.root.rotation.y = entry.visualYawRad;

        // Spin propellers continuously
        for (const rotor of entry.handle.rotors) {
          rotor.rotation.y += dt * 26;
        }
        entry.handle.strobeMat.color.setHex(pulse > 0.5 ? 0x38bdf8 : 0xfacc15);

        // Distance-adaptive 3D scale for the 40 km² map: true 1:1 up close, clearly visible up to 4 km+
        const camDist = camera.position.distanceTo(entry.visualPos);
        const targetScale =
          uavScaleModeRef.current === 'ADAPTIVE_REAL'
            ? Math.min(58, 1.0 + Math.max(0, camDist - 55) * 0.0145)
            : Math.min(72, Math.max(6, camDist * 0.024));
        entry.handle.root.scale.setScalar(targetScale);

        // Sync vertical drop-line, dynamic ground halo ring & floating label height
        const groundY = lodStreamer.getGroundElevationAt(entry.visualPos.x, entry.visualPos.z);
        const linePositions = entry.dropLine.geometry.attributes.position as THREE.BufferAttribute;
        linePositions.setXYZ(0, entry.visualPos.x, entry.visualPos.y, entry.visualPos.z);
        linePositions.setXYZ(1, entry.visualPos.x, groundY + 0.4, entry.visualPos.z);
        linePositions.needsUpdate = true;

        entry.groundRing.position.set(entry.visualPos.x, groundY + 0.6, entry.visualPos.z);
        const ringScale = Math.max(1.8, targetScale * 0.72) * (1 + pulse * 0.14);
        entry.groundRing.scale.set(ringScale, ringScale, 1);

        entry.labelSprite.position.set(
          entry.visualPos.x,
          entry.visualPos.y + targetScale * 2.1 + Math.max(4, Math.min(18, camDist * 0.025)),
          entry.visualPos.z
        );
        const labelScale = Math.min(220, Math.max(16, camDist * 0.13));
        entry.labelSprite.scale.set(labelScale, labelScale * 0.28, 1);
      });

      // Optional Follow-Selected-UAV camera tracking
      if (followRef.current) {
        const targetId = selectedIdRef.current || Object.keys(uavStatesRef.current)[0];
        const entry = targetId ? uavMapRef.current.get(targetId) : undefined;
        if (entry) {
          if (!hasPrevFollow) {
            prevFollowPos.copy(entry.visualPos);
            hasPrevFollow = true;
          } else {
            tmpFollowDelta.copy(entry.visualPos).sub(prevFollowPos);
            camera.position.add(tmpFollowDelta);
            controls.target.lerp(entry.visualPos, 1 - Math.exp(-dt * 8));
            prevFollowPos.copy(entry.visualPos);
          }
        }
      } else {
        hasPrevFollow = false;
      }

      controls.update();
      clampCameraAndTarget(camera.position, controls.target, (x, z) =>
        lodStreamer.getGroundElevationAt(x, z)
      );
      // Track directional sun shadow frustum around focused urban area for crisp real-time building shadows
      sun.target.position.copy(controls.target);
      sun.position.set(controls.target.x + 750, 1250, controls.target.z + 520);
      lodStreamer.update(camera, controls.target, now);

      // LOD-managed real-world address & landmark sprites (throttled ~120ms)
      if (now - lastLabelUpdateMs > 120) {
        lastLabelUpdateMs = now;
        const addrGroup = addressLabelsGroupRef.current;
        if (addrGroup) {
          addrGroup.visible = showAddressLabelsRef.current;
          if (showAddressLabelsRef.current && addressSpritesRef.current.length > 0) {
            const camDist = camera.position.distanceTo(controls.target);
            const items = addressSpritesRef.current;

            if (camDist > 2600) {
              const iconic = items
                .filter(
                  (it) =>
                    it.entry.tier === 1 &&
                    (it.entry.category === 'bridge' ||
                      it.entry.category === 'park' ||
                      it.entry.category === 'hospital' ||
                      it.entry.category === 'government')
                )
                .map((it) => ({
                  it,
                  d: it.worldPos.distanceTo(controls.target),
                }))
                .sort((a, b) => a.d - b.d)
                .slice(0, 18);
              const showSet = new Set(iconic.map((x) => x.it.sprite));
              for (const it of items) {
                if (showSet.has(it.sprite)) {
                  it.sprite.visible = true;
                  const distCam = camera.position.distanceTo(it.worldPos);
                  const h = Math.min(38, Math.max(10, distCam * 0.015));
                  const aspect = (it.sprite.userData?.aspect as number) || 3;
                  it.sprite.scale.set(h * aspect, h, 1);
                } else {
                  it.sprite.visible = false;
                }
              }
            } else if (camDist > 900) {
              for (const it of items) {
                const distCam = camera.position.distanceTo(it.worldPos);
                if (it.entry.tier === 1 && distCam <= 2600) {
                  it.sprite.visible = true;
                  const h = Math.min(30, Math.max(8, distCam * 0.016));
                  const aspect = (it.sprite.userData?.aspect as number) || 3;
                  it.sprite.scale.set(h * aspect, h, 1);
                } else {
                  it.sprite.visible = false;
                }
              }
            } else {
              const candidates = items
                .filter((it) => it.worldPos.distanceTo(controls.target) <= 850)
                .map((it) => ({
                  it,
                  score: it.worldPos.distanceTo(controls.target) + (it.entry.tier === 1 ? -260 : 0),
                }))
                .sort((a, b) => a.score - b.score)
                .slice(0, 28);
              const showSet = new Set(candidates.map((x) => x.it.sprite));
              for (const it of items) {
                if (showSet.has(it.sprite)) {
                  it.sprite.visible = true;
                  const distCam = camera.position.distanceTo(it.worldPos);
                  const compact = Boolean(it.sprite.userData?.compact);
                  const h = Math.min(compact ? 18 : 24, Math.max(5.5, distCam * (compact ? 0.018 : 0.022)));
                  const aspect = (it.sprite.userData?.aspect as number) || 3;
                  it.sprite.scale.set(h * aspect, h, 1);
                } else {
                  it.sprite.visible = false;
                }
              }
            }
          }
        }
      }

      renderer.render(scene, camera);
    };

    rafId = requestAnimationFrame(animate);

    const uavEntries = uavMapRef.current;

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      controls.dispose();
      lodStreamer.dispose();
      lodStreamerRef.current = null;
      uavEntries.clear();

      scene.traverse((obj) => {
        if ((obj as THREE.Mesh).geometry) {
          (obj as THREE.Mesh).geometry.dispose();
        }
        const mat = (obj as THREE.Mesh).material;
        if (Array.isArray(mat)) {
          mat.forEach((m) => {
            (m as THREE.SpriteMaterial).map?.dispose();
            m.dispose();
          });
        } else if (mat) {
          (mat as THREE.SpriteMaterial).map?.dispose();
          mat.dispose();
        }
      });
      addressSpritesRef.current = [];
      addressLabelsGroupRef.current = null;
      pickedPinGroupRef.current = null;

      renderer.dispose();
      if (renderer.domElement.parentNode === container) {
        container.removeChild(renderer.domElement);
      }
      sceneRef.current = null;
      rendererRef.current = null;
      hemiLightRef.current = null;
      sunLightRef.current = null;
      cameraRef.current = null;
      controlsRef.current = null;
    };
  }, [selectUav]);

  // 1b. Switch 3D Map Visual Theme (Dark Tactical vs Daylight)
  useEffect(() => {
    mapThemeRef.current = mapTheme;
    lodStreamerRef.current?.setTheme(mapTheme);
    applySceneTheme(mapTheme);
  }, [mapTheme]);

  // 2. Toggle 3D City Environment visibility
  useEffect(() => {
    if (cityGroupRef.current) {
      cityGroupRef.current.visible = show3DCity;
    }
  }, [show3DCity]);

  // 3. Respond to store cameraTarget (focusUav / resetCamera / focusDaNang3DView)
  useEffect(() => {
    if (!cameraTarget || !cameraRef.current || !controlsRef.current) return;
    const targetWorld = wgs84ToThree(cameraTarget.latitude, cameraTarget.longitude, 0);
    const camHeight = cameraTarget.altitude_m > 3000 ? 1850 : Math.min(480, Math.max(150, cameraTarget.altitude_m * 0.95));
    const offsetDist = cameraTarget.altitude_m > 3000 ? 2200 : 280;

    cameraRef.current.position.set(
      targetWorld.x - offsetDist * 0.75,
      camHeight,
      targetWorld.z + offsetDist * 0.9
    );
    controlsRef.current.target.set(targetWorld.x, Math.min(80, camHeight * 0.2), targetWorld.z);
    const getGroundY = (x: number, z: number) =>
      lodStreamerRef.current?.getGroundElevationAt(x, z) ?? 0;
    clampCameraAndTarget(cameraRef.current.position, controlsRef.current.target, getGroundY);
    controlsRef.current.update();
  }, [cameraTarget]);

  // 4. Render 3D Restricted Airspace Geofence Walls (NFZ)
  useEffect(() => {
    const group = zonesGroupRef.current;
    if (!group) return;

    clearThreeGroup(group);

    if (!showZones) return;

    restrictedZones.forEach((zone) => {
      if (zone.boundary.length < 3) return;
      const pts = zone.boundary.map((b) => wgs84ToThree(b.latitude, b.longitude, 0));
      const minY = Math.max(1, zone.min_altitude_m);
      const maxY = Math.max(minY + 20, zone.max_altitude_m);
      const zoneColor = zone.color || '#ef4444';

      // Extruded wall faces around perimeter
      const wallVerts: number[] = [];
      const wallIdx: number[] = [];
      const topLinePts: THREE.Vector3[] = [];

      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const baseIdx = i * 4;

        wallVerts.push(a.x, minY, a.z, b.x, minY, b.z, b.x, maxY, b.z, a.x, maxY, a.z);
        wallIdx.push(baseIdx, baseIdx + 1, baseIdx + 2, baseIdx, baseIdx + 2, baseIdx + 3);

        topLinePts.push(new THREE.Vector3(a.x, maxY, a.z), new THREE.Vector3(b.x, maxY, b.z));
        topLinePts.push(new THREE.Vector3(a.x, minY, a.z), new THREE.Vector3(a.x, maxY, a.z));
      }

      const wallGeo = new THREE.BufferGeometry();
      wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(wallVerts, 3));
      wallGeo.setIndex(wallIdx);
      wallGeo.computeVertexNormals();

      const wallMat = new THREE.MeshBasicMaterial({
        color: zoneColor,
        transparent: true,
        opacity: 0.14,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      group.add(new THREE.Mesh(wallGeo, wallMat));

      const wireGeo = new THREE.BufferGeometry().setFromPoints(topLinePts);
      group.add(
        new THREE.LineSegments(
          wireGeo,
          new THREE.LineBasicMaterial({ color: zoneColor, transparent: true, opacity: 0.85 })
        )
      );
    });
  }, [restrictedZones, showZones]);

  // Primitive ID of the currently focused flight plan (prevents 10Hz rebuilds from uavStates ticks)
  const selectedUavForFocus = selectedUavId ? uavStates[selectedUavId] : undefined;
  const focusedPlanId =
    selectedPlanId ||
    selectedUavForFocus?.flight_plan_id ||
    (selectedUavForFocus
      ? Object.values(flightPlans).find(
          (p) =>
            p.status !== 'CANCELLED' &&
            p.status !== 'COMPLETED' &&
            (p.uav_id === selectedUavForFocus.uav_id ||
              (Boolean(p.callsign) &&
                (p.callsign === selectedUavForFocus.uav_id ||
                  p.callsign === selectedUavForFocus.callsign)))
        )?.plan_id
      : undefined);

  // 5. Render Planned 4D Flight Corridors, Waypoint Beacons & Periodic Time Samples
  useEffect(() => {
    const group = plansGroupRef.current;
    if (!group) return;

    clearThreeGroup(group);

    if (!showPlans) return;

    const getGroundY = (x: number, z: number) =>
      lodStreamerRef.current?.getGroundElevationAt(x, z) ?? 0;

    Object.values(flightPlans).forEach((plan) => {
      if (plan.status === 'CANCELLED' || plan.status === 'COMPLETED') return;
      const color = plan.color || '#06b6d4';
      const pts = plan.waypoints.map((wp) => wgs84ToThree(wp.latitude, wp.longitude, wp.altitude_m));
      if (pts.length < 2) return;

      const isPlanFocused = plan.plan_id === focusedPlanId;

      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
      const lineMat = new THREE.LineDashedMaterial({
        color,
        dashSize: 28,
        gapSize: 14,
        transparent: true,
        opacity: isPlanFocused ? 0.9 : 0.65,
      });
      const line = new THREE.Line(lineGeo, lineMat);
      line.computeLineDistances();
      group.add(line);

      if (isPlanFocused) {
        const wpGeo = new THREE.SphereGeometry(6.5, 10, 10);
        const wpMat = new THREE.MeshBasicMaterial({ color });
        const poleMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.35 });

        pts.forEach((p) => {
          const sphere = new THREE.Mesh(wpGeo, wpMat);
          sphere.position.copy(p);
          group.add(sphere);

          const gy = getGroundY(p.x, p.z);
          const poleGeo = new THREE.BufferGeometry().setFromPoints([
            p,
            new THREE.Vector3(p.x, gy + 0.5, p.z),
          ]);
          group.add(new THREE.Line(poleGeo, poleMat));
        });

        const samples = sampleFlightPlanTrajectory(plan, sampleIntervalSec);
        if (samples.length > 2) {
          const tickGeo = new THREE.SphereGeometry(4.2, 8, 8);
          const tickMat = new THREE.MeshBasicMaterial({ color: '#f59e0b', transparent: true, opacity: 0.8 });
          samples.slice(1, -1).forEach((s) => {
            const tick = new THREE.Mesh(tickGeo, tickMat);
            tick.position.copy(wgs84ToThree(s.latitude, s.longitude, s.altitude_m));
            group.add(tick);
          });
        }

        const curve = new THREE.CatmullRomCurve3(pts);
        const tubeGeo = new THREE.TubeGeometry(curve, Math.max(20, pts.length * 10), 14, 10, false);
        const tubeMat = new THREE.MeshBasicMaterial({
          color: plan.plan_id === selectedPlanId ? '#d946ef' : color,
          transparent: true,
          opacity: 0.13,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        group.add(new THREE.Mesh(tubeGeo, tubeMat));
      } else {
        const endGeo = new THREE.SphereGeometry(4.2, 8, 8);
        const endMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.85 });
        for (const p of [pts[0], pts[pts.length - 1]]) {
          const sphere = new THREE.Mesh(endGeo, endMat);
          sphere.position.copy(p);
          group.add(sphere);
        }
      }
    });
  }, [flightPlans, showPlans, sampleIntervalSec, selectedPlanId, focusedPlanId]);

  // 5b. Render Expected 4D Planned Position Ghost Markers P_plan(t)
  const effectiveTimeMs = Date.parse(inspectTimeUtc || (mode === 'DEMO' ? simClockIso : wallClockIso));
  useEffect(() => {
    const group = plannedGhostsGroupRef.current;
    if (!group) return;

    clearThreeGroup(group);

    if (!showPlans || !showPlannedGhosts || !Number.isFinite(effectiveTimeMs)) return;

    const ghostGeo = new THREE.OctahedronGeometry(12, 0);
    const ghostMat = new THREE.MeshBasicMaterial({
      color: '#d946ef',
      wireframe: true,
      transparent: true,
      opacity: 0.92,
    });
    const ghostCoreGeo = new THREE.SphereGeometry(5, 8, 8);
    const ghostCoreMat = new THREE.MeshBasicMaterial({
      color: '#f0abfc',
      transparent: true,
      opacity: 0.85,
    });
    const dropMat = new THREE.LineBasicMaterial({
      color: '#d946ef',
      transparent: true,
      opacity: 0.45,
    });

    Object.values(flightPlans).forEach((plan) => {
      if (plan.status === 'CANCELLED' || plan.status === 'COMPLETED') return;
      const planned = interpolatePlannedPositionAt(plan, effectiveTimeMs);
      if (!planned) return;
      if (plan.plan_id !== focusedPlanId && planned.status_at_time !== 'IN_FLIGHT') return;

      const worldPos = wgs84ToThree(planned.latitude, planned.longitude, planned.altitude_m);
      const wireMesh = new THREE.Mesh(ghostGeo, ghostMat);
      wireMesh.position.copy(worldPos);
      group.add(wireMesh);

      const coreMesh = new THREE.Mesh(ghostCoreGeo, ghostCoreMat);
      coreMesh.position.copy(worldPos);
      group.add(coreMesh);

      const dropGeo = new THREE.BufferGeometry().setFromPoints([
        worldPos.clone(),
        new THREE.Vector3(worldPos.x, 1.5, worldPos.z),
      ]);
      group.add(new THREE.Line(dropGeo, dropMat));

      const labelTitle = `Kế hoạch ${plan.callsign || plan.uav_id}`;
      const statusText =
        planned.status_at_time === 'BEFORE_DEPARTURE'
          ? 'Chờ cất cánh'
          : planned.status_at_time === 'AFTER_ARRIVAL'
          ? 'Đã hạ cánh'
          : `${Math.round(planned.progress_percent)}%`;
      const labelSub = `${statusText} • ${Math.round(planned.altitude_m)}m`;
      const sprite = createOrUpdateLabelSprite(undefined, labelTitle, labelSub, '#d946ef', false);
      sprite.position.set(worldPos.x, worldPos.y + 34, worldPos.z);
      sprite.scale.set(110, 31, 1);
      group.add(sprite);
    });
  }, [flightPlans, showPlans, showPlannedGhosts, effectiveTimeMs, focusedPlanId]);

  // 6. Sync Live / Demo UAV 3D Entities & Trails
  useEffect(() => {
    const layer = uavLayerGroupRef.current;
    if (!layer) return;

    const currentIds = new Set(Object.keys(uavStates));

    // Remove departed UAVs
    uavMapRef.current.forEach((entry, id) => {
      if (!currentIds.has(id)) {
        layer.remove(
          entry.handle.root,
          entry.labelSprite,
          entry.dropLine,
          entry.groundRing,
          entry.trailLine,
          entry.predictionLine
        );
        disposeThreeObject(entry.handle.root);
        disposeThreeObject(entry.labelSprite);
        disposeThreeObject(entry.dropLine);
        disposeThreeObject(entry.groundRing);
        disposeThreeObject(entry.trailLine);
        disposeThreeObject(entry.predictionLine);
        uavMapRef.current.delete(id);
      }
    });

    const conflictingIds = new Set<string>();
    conflicts.forEach((c) => {
      conflictingIds.add(c.uav_a_id);
      conflictingIds.add(c.uav_b_id);
    });

    const getGroundY = (x: number, z: number) =>
      lodStreamerRef.current?.getGroundElevationAt(x, z) ?? 0;

    Object.values(uavStates).forEach((uav) => {
      const targetPos = resolveUavWorldPos(
        uav.position.latitude,
        uav.position.longitude,
        uav.position.altitude_m,
        uav.position.altitude_reference,
        getGroundY
      );
      const targetYawRad = -((uav.velocity.heading_deg ?? 0) * Math.PI) / 180;
      const isConflicting = conflictingIds.has(uav.uav_id);
      const accentHex = getStatusHex(uav, isConflicting);
      const isSelected = selectedUavId === uav.uav_id;
      const tier = getAltitudeTier(uav.position.altitude_m);
      const labelTitle = isConflicting ? `⚠ ${uav.uav_id}` : uav.uav_id;
      const labelSub = `${Math.round(uav.position.altitude_m)}m ${uav.position.altitude_reference} (${tier}) • ${Math.round(uav.velocity.ground_speed_mps)}m/s`;
      const cacheKey = `${labelTitle}|${labelSub}|${accentHex}|${isSelected}`;

      let entry = uavMapRef.current.get(uav.uav_id);
      if (!entry) {
        const handle = buildArticulatedUav(uav.uav_id, uav.uav_profile?.uav_type, accentHex);
        handle.root.position.copy(targetPos);
        handle.root.rotation.y = targetYawRad;

        const labelSprite = createOrUpdateLabelSprite(undefined, labelTitle, labelSub, accentHex, isSelected);
        labelSprite.position.set(targetPos.x, targetPos.y + 30, targetPos.z);

        const dropGeo = new THREE.BufferGeometry().setFromPoints([
          targetPos.clone(),
          new THREE.Vector3(targetPos.x, 1.2, targetPos.z),
        ]);
        const dropLine = new THREE.Line(
          dropGeo,
          new THREE.LineBasicMaterial({ color: accentHex, transparent: true, opacity: 0.6 })
        );

        const groundRing = new THREE.Mesh(
          new THREE.RingGeometry(1.0, 1.45, 28),
          new THREE.MeshBasicMaterial({
            color: accentHex,
            transparent: true,
            opacity: 0.72,
            side: THREE.DoubleSide,
          })
        );
        groundRing.rotation.x = -Math.PI / 2;
        groundRing.position.set(targetPos.x, 1.3, targetPos.z);

        const trailLine = new THREE.Line(
          new THREE.BufferGeometry(),
          new THREE.LineBasicMaterial({ color: accentHex, transparent: true, opacity: 0.9 })
        );

        const predictionLine = new THREE.Line(
          new THREE.BufferGeometry(),
          new THREE.LineDashedMaterial({
            color: '#facc15',
            dashSize: 16,
            gapSize: 10,
            transparent: true,
            opacity: 0.95,
          })
        );

        layer.add(handle.root, labelSprite, dropLine, groundRing, trailLine, predictionLine);
        entry = {
          uavId: uav.uav_id,
          uavType: uav.uav_profile?.uav_type,
          handle,
          targetPos: targetPos.clone(),
          visualPos: targetPos.clone(),
          targetYawRad,
          visualYawRad: targetYawRad,
          labelSprite,
          labelCacheKey: cacheKey,
          dropLine,
          groundRing,
          trailLine,
          predictionLine,
        };
        uavMapRef.current.set(uav.uav_id, entry);
      } else {
        entry.targetPos.copy(targetPos);
        entry.targetYawRad = targetYawRad;
        entry.handle.accentMat.color.set(accentHex);
        entry.handle.accentMat.emissive.set(accentHex);
        (entry.dropLine.material as THREE.LineBasicMaterial).color.set(accentHex);
        (entry.groundRing.material as THREE.MeshBasicMaterial).color.set(isSelected ? '#facc15' : accentHex);

        if (entry.labelCacheKey !== cacheKey) {
          createOrUpdateLabelSprite(entry.labelSprite, labelTitle, labelSub, accentHex, isSelected);
          entry.labelCacheKey = cacheKey;
        }
      }

      // Live Trail Geometry (break on any jump > 250m so wrap-arounds never slash across the map)
      let trailStartIdx = 0;
      for (let i = uav.trail.length - 1; i > 0; i--) {
        const dM = haversineDistanceMeters(
          uav.trail[i - 1].latitude,
          uav.trail[i - 1].longitude,
          uav.trail[i].latitude,
          uav.trail[i].longitude
        );
        if (dM > 250) {
          trailStartIdx = i;
          break;
        }
      }
      const cleanTrail = trailStartIdx > 0 ? uav.trail.slice(trailStartIdx) : uav.trail;
      entry.trailLine.visible = showTrails && cleanTrail.length > 1;
      if (entry.trailLine.visible) {
        const trailPts = cleanTrail.map((pt) =>
          resolveUavWorldPos(
            pt.latitude,
            pt.longitude,
            pt.altitude_m,
            uav.position.altitude_reference,
            getGroundY
          )
        );
        entry.trailLine.geometry.dispose();
        entry.trailLine.geometry = new THREE.BufferGeometry().setFromPoints(trailPts);
        (entry.trailLine.material as THREE.LineBasicMaterial).color.set(accentHex);
      }

      // Forward Dashed Prediction ("- - - -")
      const linkedPlan = uav.flight_plan_id ? flightPlans[uav.flight_plan_id] : undefined;
      const prediction = showPredictions ? predictForwardPath(uav, linkedPlan) : null;
      entry.predictionLine.visible = Boolean(showPredictions && prediction && prediction.points.length > 1);
      if (entry.predictionLine.visible && prediction) {
        const predPts = prediction.points.map((pt) =>
          resolveUavWorldPos(
            pt.latitude,
            pt.longitude,
            pt.altitude_m,
            uav.position.altitude_reference,
            getGroundY
          )
        );
        entry.predictionLine.geometry.dispose();
        entry.predictionLine.geometry = new THREE.BufferGeometry().setFromPoints(predPts);
        entry.predictionLine.computeLineDistances();
        (entry.predictionLine.material as THREE.LineDashedMaterial).color.set(
          isConflicting ? '#ef4444' : '#facc15'
        );
      }
    });
  }, [uavStates, flightPlans, selectedUavId, showTrails, showPredictions, conflicts]);

  // 7. Render Tactical Conflicts & Resolution Preview Trajectory
  useEffect(() => {
    const group = tacticalGroupRef.current;
    if (!group) return;

    if (conflicts.length === 0 && !previewedOption) {
      if (group.children.length > 0) {
        clearThreeGroup(group);
      }
      return;
    }

    clearThreeGroup(group);

    conflicts.forEach((c) => {
      const cpa = wgs84ToThree(
        c.uav_a_position_at_cpa.latitude,
        c.uav_a_position_at_cpa.longitude,
        c.uav_a_position_at_cpa.altitude_m
      );

      // Inner red danger core + outer wireframe shockwave sphere
      const core = new THREE.Mesh(
        new THREE.SphereGeometry(18, 18, 18),
        new THREE.MeshBasicMaterial({ color: '#ef4444', transparent: true, opacity: 0.42 })
      );
      core.position.copy(cpa);
      group.add(core);

      const halo = new THREE.Mesh(
        new THREE.SphereGeometry(28, 16, 12),
        new THREE.MeshBasicMaterial({ color: '#f87171', wireframe: true, transparent: true, opacity: 0.72 })
      );
      halo.position.copy(cpa);
      group.add(halo);

      // CPA vertical drop-line to river/ground
      const cpaDropGeo = new THREE.BufferGeometry().setFromPoints([
        cpa.clone(),
        new THREE.Vector3(cpa.x, 1.5, cpa.z),
      ]);
      group.add(
        new THREE.Line(
          cpaDropGeo,
          new THREE.LineBasicMaterial({ color: '#ef4444', transparent: true, opacity: 0.65 })
        )
      );

      // Floating CPA / NFZ warning sprite
      const cpaBadge = createOrUpdateLabelSprite(
        undefined,
        c.conflict_type === 'UAV_NFZ'
          ? `⛔ XÂM NHẬP NFZ (${c.time_to_cpa_seconds}s)`
          : `⚠ CPA XUNG ĐỘT (${c.time_to_cpa_seconds}s)`,
        c.conflict_type === 'UAV_NFZ'
          ? `${c.uav_a_id} → ${c.zone_name || c.uav_b_id}`
          : `Khoảng cách: ${c.cpa_horizontal_distance_m}m • ΔZ: ${c.cpa_vertical_distance_m}m`,
        '#ef4444',
        false
      );
      cpaBadge.position.set(cpa.x, cpa.y + 42, cpa.z);
      cpaBadge.scale.set(145, 42, 1);
      group.add(cpaBadge);

      const uavA = uavStates[c.uav_a_id];
      const uavB = uavStates[c.uav_b_id];
      if (uavA && uavB) {
        const posA = wgs84ToThree(uavA.position.latitude, uavA.position.longitude, uavA.position.altitude_m);
        const posB = wgs84ToThree(uavB.position.latitude, uavB.position.longitude, uavB.position.altitude_m);
        const linkGeo = new THREE.BufferGeometry().setFromPoints([posA, posB]);
        const linkMat = new THREE.LineDashedMaterial({
          color: '#ef4444',
          dashSize: 12,
          gapSize: 6,
        });
        const linkLine = new THREE.Line(linkGeo, linkMat);
        linkLine.computeLineDistances();
        group.add(linkLine);
      }
    });

    if (previewedOption && previewedOption.projected_trajectory.length > 1) {
      const pts = previewedOption.projected_trajectory.map((pt) =>
        wgs84ToThree(pt.latitude, pt.longitude, pt.altitude_m)
      );
      const curve = new THREE.CatmullRomCurve3(pts);
      const tubeGeo = new THREE.TubeGeometry(curve, 40, 2.6, 8, false);
      const tubeMat = new THREE.MeshBasicMaterial({
        color: '#10b981',
        transparent: true,
        opacity: 0.85,
      });
      group.add(new THREE.Mesh(tubeGeo, tubeMat));

      const nodeGeo = new THREE.SphereGeometry(5.5, 10, 10);
      const nodeMat = new THREE.MeshBasicMaterial({ color: '#34d399' });
      pts.forEach((pt) => {
        const orb = new THREE.Mesh(nodeGeo, nodeMat);
        orb.position.copy(pt);
        group.add(orb);
      });
    }
  }, [conflicts, previewedOption, uavStates]);

  // 8. Load Real OSM 40 km² Address Dataset & Build LOD-Managed 3D Pill Sprites
  useEffect(() => {
    let active = true;
    void loadDaNangAddressDataset()
      .then((dataset) => {
        if (!active) return;
        setAddressDataset(dataset);
        setSearchResults(searchDaNangPlaces(dataset, '', 10));
      })
      .catch((err) => {
        console.warn('[City3DViewer] Could not load real OSM addresses.json:', err);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const group = addressLabelsGroupRef.current;
    if (!group || !addressDataset) return;

    clearThreeGroup(group);
    addressSpritesRef.current = [];

    // Deduplicate tier-1 landmarks by normalized name (merges dual bridge endpoints into one midpoint)
    const tier1Buckets = new Map<string, DaNangPlaceEntry[]>();
    for (const p of addressDataset.places) {
      if (p.tier !== 1) continue;
      const key = normalizeVietnamese(p.name);
      const list = tier1Buckets.get(key);
      if (list) list.push(p);
      else tier1Buckets.set(key, [p]);
    }
    const tier1: DaNangPlaceEntry[] = [];
    for (const list of tier1Buckets.values()) {
      if (list.length === 1) {
        tier1.push(list[0]);
      } else {
        const avgLat = list.reduce((s, x) => s + x.lat, 0) / list.length;
        const avgLon = list.reduce((s, x) => s + x.lon, 0) / list.length;
        tier1.push({ ...list[0], lat: avgLat, lon: avgLon });
      }
    }
    const seenLabelNames = new Set(tier1.map((p) => normalizeVietnamese(p.name)));
    const tier2All = addressDataset.places.filter((p) => p.tier === 2);

    // Spatially thin tier-2 entries so total 3D sprites stay lean (<= 160 total)
    const maxTotal = 160;
    const pickedTier2: DaNangPlaceEntry[] = [];
    const keptCoords: Array<{ lat: number; lon: number }> = tier1.map((p) => ({
      lat: p.lat,
      lon: p.lon,
    }));
    const tier2Priority = [...tier2All].sort((a, b) => {
      const aScore = a.category === 'street' ? 1 : a.category === 'park' || a.category === 'hospital' ? 0 : 2;
      const bScore = b.category === 'street' ? 1 : b.category === 'park' || b.category === 'hospital' ? 0 : 2;
      return aScore - bScore;
    });

    for (const p of tier2Priority) {
      if (tier1.length + pickedTier2.length >= maxTotal) break;
      const normName = normalizeVietnamese(p.name);
      if (seenLabelNames.has(normName)) continue;
      const tooClose = keptCoords.some(
        (k) => haversineDistanceMeters(p.lat, p.lon, k.lat, k.lon) < 260
      );
      if (tooClose) continue;
      seenLabelNames.add(normName);
      pickedTier2.push(p);
      keptCoords.push({ lat: p.lat, lon: p.lon });
    }

    const getGroundY = (x: number, z: number) =>
      lodStreamerRef.current?.getGroundElevationAt(x, z) ?? 0;

    const allSprites: Array<{ sprite: THREE.Sprite; entry: DaNangPlaceEntry; worldPos: THREE.Vector3 }> = [];
    for (const entry of [...tier1, ...pickedTier2]) {
      const meta = CATEGORY_META[entry.category] ?? CATEGORY_META.landmark;
      const isCompact = entry.tier !== 1;
      const sprite = createAddressPillSprite(entry.name, meta.color, isCompact);
      const wp = wgs84ToThree(entry.lat, entry.lon, 0);
      const elevOffset = entry.category === 'bridge' ? 38 : entry.tier === 1 ? 48 : 30;
      wp.y = getGroundY(wp.x, wp.z) + elevOffset;
      sprite.position.copy(wp);
      sprite.visible = false;
      group.add(sprite);
      allSprites.push({ sprite, entry, worldPos: wp });
    }

    addressSpritesRef.current = allSprites;
  }, [addressDataset]);

  // Re-sync 3D label heights once LOD overview elevation grid is ready
  useEffect(() => {
    if (!lodStats?.ready || addressSpritesRef.current.length === 0) return;
    const getGroundY = (x: number, z: number) =>
      lodStreamerRef.current?.getGroundElevationAt(x, z) ?? 0;
    for (const item of addressSpritesRef.current) {
      const elevOffset = item.entry.category === 'bridge' ? 38 : item.entry.tier === 1 ? 48 : 30;
      item.worldPos.y = getGroundY(item.worldPos.x, item.worldPos.z) + elevOffset;
      item.sprite.position.copy(item.worldPos);
    }
  }, [lodStats?.ready]);

  // 9. Debounced Offline + Online Real Address Search
  useEffect(() => {
    if (!addressDataset) return;
    const localHits = searchDaNangPlaces(addressDataset, searchQuery, 10);
    setSearchResults(localHits);

    const trimmed = searchQuery.trim();
    if (trimmed.length < 3 || localHits.length >= 5) {
      setOnlineSearching(false);
      return;
    }

    let cancelled = false;
    setOnlineSearching(true);
    const timer = window.setTimeout(() => {
      void searchDaNangPlacesOnline(trimmed, 6).then((onlineHits) => {
        if (cancelled) return;
        setOnlineSearching(false);
        if (onlineHits.length === 0) return;
        setSearchResults((prev) => {
          const seen = new Set(prev.map((x) => `${x.name.toLowerCase()}|${x.lat.toFixed(4)}|${x.lon.toFixed(4)}`));
          const merged = [...prev];
          for (const oh of onlineHits) {
            const key = `${oh.name.toLowerCase()}|${oh.lat.toFixed(4)}|${oh.lon.toFixed(4)}`;
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(oh);
            }
          }
          return merged.slice(0, 12);
        });
      });
    }, 380);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchQuery, addressDataset]);

  // Close search dropdown on outside click
  useEffect(() => {
    const onDocDown = (ev: MouseEvent) => {
      if (searchContainerRef.current && !searchContainerRef.current.contains(ev.target as Node)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, []);

  // 10. Render Picked Address Pin & A -> B Route Preview Pins in 3D
  useEffect(() => {
    const group = pickedPinGroupRef.current;
    if (!group) return;
    clearThreeGroup(group);

    const getGroundY = (x: number, z: number) =>
      lodStreamerRef.current?.getGroundElevationAt(x, z) ?? 0;

    const addPin = (
      lat: number,
      lon: number,
      colorHex: string,
      pinHeight: number,
      badgeText?: string
    ) => {
      const p = wgs84ToThree(lat, lon, 0);
      const gy = getGroundY(p.x, p.z);
      const topY = gy + pinHeight;

      const lineGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(p.x, gy + 0.5, p.z),
        new THREE.Vector3(p.x, topY, p.z),
      ]);
      group.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: colorHex })));

      const orb = new THREE.Mesh(
        new THREE.SphereGeometry(6.5, 14, 14),
        new THREE.MeshBasicMaterial({ color: colorHex })
      );
      orb.position.set(p.x, topY, p.z);
      group.add(orb);

      const ring = new THREE.Mesh(
        new THREE.RingGeometry(8, 14, 28),
        new THREE.MeshBasicMaterial({
          color: colorHex,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.78,
        })
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(p.x, gy + 1.2, p.z);
      group.add(ring);

      if (badgeText) {
        const badge = createAddressPillSprite(badgeText, colorHex, false);
        const aspect = (badge.userData?.aspect as number) || 3;
        badge.position.set(p.x, topY + 22, p.z);
        badge.scale.set(aspect * 22, 22, 1);
        group.add(badge);
      }

      return new THREE.Vector3(p.x, topY, p.z);
    };

    if (pickedAddress) {
      addPin(pickedAddress.lat, pickedAddress.lon, '#f43f5e', 56, pickedAddress.title);
    }

    let posA: THREE.Vector3 | null = null;
    let posB: THREE.Vector3 | null = null;
    if (routePointA) {
      posA = addPin(routePointA.lat, routePointA.lon, '#06b6d4', 72, `A: ${routePointA.title}`);
    }
    if (routePointB) {
      posB = addPin(routePointB.lat, routePointB.lon, '#10b981', 72, `B: ${routePointB.title}`);
    }

    if (posA && posB) {
      const mid = posA.clone().lerp(posB, 0.5);
      const distM = posA.distanceTo(posB);
      mid.y += Math.min(180, Math.max(40, distM * 0.14));
      const curve = new THREE.QuadraticBezierCurve3(posA, mid, posB);
      const pts = curve.getPoints(40);
      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
      const lineMat = new THREE.LineDashedMaterial({
        color: '#22d3ee',
        dashSize: 24,
        gapSize: 12,
      });
      const arc = new THREE.Line(lineGeo, lineMat);
      arc.computeLineDistances();
      group.add(arc);
    }
  }, [pickedAddress, routePointA, routePointB]);

  const handleSelectPlace = (place: DaNangPlaceEntry) => {
    const wp = wgs84ToThree(place.lat, place.lon, 0);
    const groundY = lodStreamerRef.current?.getGroundElevationAt(wp.x, wp.z) ?? 0;
    const target = new THREE.Vector3(wp.x, groundY + 12, wp.z);
    const camPos = new THREE.Vector3(wp.x - 160, groundY + 175, wp.z + 200);
    flyCameraPreset(camPos, target);

    const meta = CATEGORY_META[place.category] ?? CATEGORY_META.landmark;
    const subParts = [
      meta.label,
      place.street && place.street !== place.name ? `Đường ${place.street}` : undefined,
      place.ward,
    ].filter((v): v is string => Boolean(v));

    pickRequestIdRef.current++;
    setPickedAddress({
      title: place.name,
      subtitle: subParts.join(' • ') || 'Đà Nẵng',
      lat: place.lat,
      lon: place.lon,
      elevationM: Math.max(0, Math.round(groundY)),
      source: place.id.startsWith('photon-') ? 'OSM_LIVE' : 'OSM_LOCAL',
      category: place.category,
      street: place.street,
      ward: place.ward,
      housenumber: place.housenumber,
    });
    setSearchQuery(place.name);
    setSearchOpen(false);
  };

  const copyText = (text: string, tag: 'single' | 'route') => {
    try {
      void navigator.clipboard?.writeText(text);
    } catch {
      // ignore clipboard restrictions
    }
    setCopiedTag(tag);
    window.setTimeout(() => setCopiedTag((curr) => (curr === tag ? null : curr)), 1600);
  };

  const routeDistanceM =
    routePointA && routePointB
      ? haversineDistanceMeters(
          routePointA.lat,
          routePointA.lon,
          routePointB.lat,
          routePointB.lon
        )
      : null;

  const activeUavs = Object.values(uavStates);

  return (
    <div className="relative w-full h-full overflow-hidden select-none bg-[#07101f]">
      {/* WebGL Three.js Canvas Mount */}
      <div ref={containerRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

      {/* Top-Center Floating Real-Address Search Bar (40 km² Da Nang OSM) */}
      <div
        ref={searchContainerRef}
        className="absolute top-14 left-1/2 -translate-x-1/2 z-20 w-80 max-w-[calc(100%-24rem)] font-sans"
      >
        <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-950/90 border border-slate-700/80 shadow-xl backdrop-blur-md focus-within:border-cyan-500/80 transition-colors">
          <Search className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          <input
            type="text"
            value={searchQuery}
            onFocus={() => setSearchOpen(true)}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setSearchOpen(true);
            }}
            placeholder="Tìm đường, địa điểm 40 km² Đà Nẵng..."
            className="flex-1 bg-transparent text-[11px] text-slate-100 placeholder:text-slate-400 focus:outline-none min-w-0"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                if (addressDataset) setSearchResults(searchDaNangPlaces(addressDataset, '', 10));
              }}
              className="p-0.5 text-slate-400 hover:text-white rounded"
              title="Xóa từ khóa"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {searchOpen && (
          <div className="mt-1.5 rounded-lg bg-slate-950/95 border border-slate-700/80 shadow-2xl backdrop-blur-xl overflow-hidden">
            <div className="px-2.5 py-1 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between text-[9px] font-mono text-slate-400">
              <span>
                {addressDataset
                  ? `Dữ liệu OSM thực • ${addressDataset.counts.total.toLocaleString()} mục`
                  : 'Đang tải danh mục địa chỉ...'}
              </span>
              {onlineSearching && <span className="text-cyan-400">Đang tìm live...</span>}
            </div>
            <div className="max-h-60 overflow-y-auto divide-y divide-slate-800/70">
              {searchResults.length === 0 ? (
                <div className="px-3 py-2.5 text-[11px] text-slate-400 text-center">
                  Không tìm thấy địa điểm trong vùng 40 km² Đà Nẵng.
                </div>
              ) : (
                searchResults.map((place) => {
                  const meta = CATEGORY_META[place.category] ?? CATEGORY_META.landmark;
                  return (
                    <button
                      key={place.id}
                      type="button"
                      onClick={() => handleSelectPlace(place)}
                      className="w-full px-2.5 py-2 text-left hover:bg-slate-800/80 transition-colors flex items-start gap-2"
                    >
                      <span
                        className="mt-1 w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: meta.color }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-[11px] font-semibold text-slate-100 truncate">
                            {place.name}
                          </span>
                          <span
                            className="text-[9px] px-1.5 py-0.5 rounded font-medium shrink-0"
                            style={{ color: meta.color, backgroundColor: meta.pillBg }}
                          >
                            {meta.label}
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-400 truncate">
                          {[place.street && place.street !== place.name ? `Đường ${place.street}` : null, place.ward]
                            .filter(Boolean)
                            .join(' • ') || `${place.lat.toFixed(5)}, ${place.lon.toFixed(5)}`}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>

      {/* Top-Left Compact 3D Airspace HUD (shown only when left flight list and Khối 5 panel are closed) */}
      {!leftPanelOpen && !tacticalPanelOpen && (
      <div className="absolute top-4 left-4 z-10 w-68 bg-slate-950/85 backdrop-blur-md border border-slate-700/70 rounded-lg shadow-xl overflow-hidden text-xs">
        <button
          onClick={() => setHudExpanded(!hudExpanded)}
          className="w-full px-3 py-2 flex items-center justify-between bg-slate-900/90 border-b border-slate-800 text-left hover:bg-slate-800/80 transition-colors"
        >
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                connectionStatus === 'CONNECTED' ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'
              }`}
            />
            <span className="font-mono font-bold text-[11px] text-slate-200 uppercase tracking-wide">
              3D Airspace HUD ({mode})
            </span>
          </div>
          {hudExpanded ? (
            <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
          )}
        </button>

        {hudExpanded && (
          <div className="p-2.5 space-y-1.5 font-mono text-[10px]">
            {activeUavs.length === 0 ? (
              <div className="text-slate-500 py-1">Chưa có UAV hoạt động...</div>
            ) : (
              activeUavs.map((u) => (
                <button
                  key={u.uav_id}
                  onClick={() => {
                    focusUav(u.uav_id);
                  }}
                  className={`w-full flex items-center justify-between px-2 py-1 rounded border text-left transition-all ${
                    selectedUavId === u.uav_id
                      ? 'bg-cyan-950/70 border-cyan-500/60 text-cyan-200'
                      : 'bg-slate-900/60 border-slate-800/80 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  <span className="font-bold truncate">{u.uav_id}</span>
                  <span className="text-cyan-400">
                    {Math.round(u.position.altitude_m)}m {u.position.altitude_reference}
                  </span>
                  <span className="text-slate-400">
                    {Math.round(u.velocity.ground_speed_mps)}m/s
                  </span>
                </button>
              ))
            )}
          </div>
        )}
      </div>
      )}

      {/* Top-Right 3D Controls & Camera Presets (offset below top-center switcher) */}
      <div className="absolute top-14 right-4 z-10 flex flex-col gap-2 bg-slate-900/90 backdrop-blur-md p-2.5 rounded-lg border border-slate-700/60 shadow-xl w-52">
        <button
          type="button"
          onClick={() => setControlsOpen(!controlsOpen)}
          className="flex items-center justify-between text-[10px] font-semibold text-slate-300 uppercase tracking-wider px-0.5 hover:text-white"
        >
          <span>Góc nhìn &amp; Lớp 3D</span>
          {controlsOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        {controlsOpen && (
        <>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            onClick={() => flyCameraPreset(new THREE.Vector3(-280, 175, 290), new THREE.Vector3(85, 20, 10))}
            className="flex items-center justify-center gap-1 py-1.5 px-2 text-[11px] font-medium text-cyan-300 bg-cyan-950/70 hover:bg-cyan-900/80 rounded border border-cyan-700/70 transition-all"
          >
            <Compass className="w-3 h-3" />
            Cầu Rồng
          </button>
          <button
            onClick={() => flyCameraPreset(new THREE.Vector3(-1850, 1450, 2450), new THREE.Vector3(235, 20, 350))}
            className="py-1.5 px-2 text-[11px] font-medium text-slate-200 bg-slate-800/90 hover:bg-slate-700 rounded border border-slate-700 transition-all"
          >
            Toàn cảnh
          </button>
        </div>

        <button
          onClick={() => {
            const p = wgs84ToThree(16.054, 108.2305, 0);
            flyCameraPreset(new THREE.Vector3(p.x - 1650, 1250, p.z + 2450), new THREE.Vector3(p.x, 25, p.z));
          }}
          className="flex items-center justify-center gap-1.5 py-1.5 px-2 text-[11px] font-semibold text-amber-300 bg-amber-950/50 hover:bg-amber-900/60 rounded border border-amber-600/60 transition-all"
        >
          <Layers className="w-3.5 h-3.5" />
          Khu 3D Thực (40 km² HD)
        </button>

        <button
          onClick={() => {
            const p = wgs84ToThree(16.0326, 108.2339, 0);
            flyCameraPreset(new THREE.Vector3(p.x - 820, 420, p.z + 920), new THREE.Vector3(p.x, 25, p.z));
          }}
          className="flex items-center justify-center gap-1.5 py-1.5 px-2 text-[10px] font-semibold text-emerald-300 bg-emerald-950/50 hover:bg-emerald-900/60 rounded border border-emerald-600/60 transition-all"
        >
          <Navigation className="w-3 h-3" />
          Khu Nam (CV Châu Á · Tiên Sơn)
        </button>

        <button
          onClick={() => {
            if (!followSelected && !selectedUavId && activeUavs.length > 0) {
              selectUav(activeUavs[0].uav_id);
            }
            setFollowSelected(!followSelected);
          }}
          className={`flex items-center justify-center gap-1.5 py-1.5 px-2 text-[11px] font-semibold rounded border transition-all ${
            followSelected
              ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/60 shadow-sm'
              : 'bg-slate-800/80 text-slate-300 border-slate-700 hover:bg-slate-700'
          }`}
        >
          <Crosshair className="w-3.5 h-3.5" />
          <span>{followSelected ? 'Đang bám theo UAV' : 'Bám theo UAV'}</span>
        </button>

        <div className="border-t border-slate-800 my-0.5" />

        <div className="flex flex-col gap-1">
          <label className="flex items-center gap-2 text-xs text-slate-300 px-0.5 cursor-pointer hover:text-white">
            <input
              type="checkbox"
              checked={show3DCity}
              onChange={() => useMonitoringStore.getState().toggleLayer('city3d')}
              className="rounded bg-slate-800 border-slate-700 text-cyan-500 focus:ring-0"
            />
            Đô thị Đà Nẵng &amp; Cầu
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300 px-0.5 cursor-pointer hover:text-white">
            <input
              type="checkbox"
              checked={showZones}
              onChange={() => useMonitoringStore.getState().toggleLayer('zones')}
              className="rounded bg-slate-800 border-slate-700 text-cyan-500 focus:ring-0"
            />
            Vùng hạn chế 3D (NFZ)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300 px-0.5 cursor-pointer hover:text-white">
            <input
              type="checkbox"
              checked={showPlans}
              onChange={() => useMonitoringStore.getState().toggleLayer('plans')}
              className="rounded bg-slate-800 border-slate-700 text-cyan-500 focus:ring-0"
            />
            Kế hoạch bay dự kiến
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300 px-0.5 cursor-pointer hover:text-white">
            <input
              type="checkbox"
              checked={showPlannedGhosts}
              onChange={() => useMonitoringStore.getState().toggleLayer('ghosts')}
              className="rounded bg-slate-800 border-slate-700 text-fuchsia-500 focus:ring-0"
            />
            Vị trí kế hoạch P(t)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300 px-0.5 cursor-pointer hover:text-white">
            <input
              type="checkbox"
              checked={showTrails}
              onChange={() => useMonitoringStore.getState().toggleLayer('trails')}
              className="rounded bg-slate-800 border-slate-700 text-cyan-500 focus:ring-0"
            />
            Vệt bay thực tế (Trails)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300 px-0.5 cursor-pointer hover:text-white">
            <input
              type="checkbox"
              checked={showPredictions}
              onChange={() => useMonitoringStore.getState().toggleLayer('predictions')}
              className="rounded bg-slate-800 border-slate-700 text-amber-500 focus:ring-0"
            />
            Dự đoán đường đi (- - - -)
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-300 px-0.5 cursor-pointer hover:text-white">
            <input
              type="checkbox"
              checked={showAddressLabels}
              onChange={() => setShowAddressLabels((v) => !v)}
              className="rounded bg-slate-800 border-slate-700 text-emerald-500 focus:ring-0"
            />
            Nhãn địa danh &amp; đường thật
          </label>
        </div>

        <button
          onClick={() =>
            setUavScaleMode(uavScaleMode === 'ADAPTIVE_REAL' ? 'HERO' : 'ADAPTIVE_REAL')
          }
          className="mt-0.5 flex items-center justify-center gap-1.5 py-1 px-2 text-[10px] font-mono text-slate-300 bg-slate-950/70 hover:bg-slate-800 rounded border border-slate-800 transition-all"
        >
          <Eye className="w-3 h-3 text-cyan-400" />
          {uavScaleMode === 'ADAPTIVE_REAL'
            ? 'Cỡ UAV: Tự động (Thật gần / Rõ xa)'
            : 'Cỡ UAV: Nổi bật (MVP)'}
        </button>

        <button
          onClick={() => setMapTheme(mapTheme === 'DARK_TACTICAL' ? 'DAYLIGHT' : 'DARK_TACTICAL')}
          className="flex items-center justify-center gap-1.5 py-1 px-2 text-[10px] font-mono text-slate-300 bg-slate-950/70 hover:bg-slate-800 rounded border border-slate-800 transition-all"
        >
          {mapTheme === 'DARK_TACTICAL' ? (
            <>
              <Moon className="w-3 h-3 text-cyan-400" />
              Nền: Đêm chiến thuật
            </>
          ) : (
            <>
              <Sun className="w-3 h-3 text-amber-400" />
              Nền: Ban ngày thực tế
            </>
          )}
        </button>
        </>
        )}
      </div>

      {/* Bottom-Left LOD Streaming Status Pill */}
      {lodStats && (
        <div className="absolute bottom-11 left-4 z-10 flex items-center gap-2 px-2.5 py-1 rounded-md bg-slate-950/85 border border-slate-700/80 text-[10px] font-mono text-slate-300 backdrop-blur-sm pointer-events-none">
          <span
            className={`w-2 h-2 rounded-full ${
              lodStats.loadingCount > 0
                ? 'bg-amber-400 animate-pulse'
                : lodStats.activeHighCells > 0
                  ? 'bg-emerald-400'
                  : 'bg-cyan-400'
            }`}
          />
          <span>
            LOD Map: <b className="text-slate-100">{lodStats.modeLabel}</b>
            {lodStats.cachedHighCells > 0 ? ` • Cache ${lodStats.cachedHighCells}/${lodStats.totalCells}` : ''}
            {lodStats.loadingCount > 0 ? ` • Đang tải ${lodStats.loadingCount} ô...` : ''}
          </span>
        </div>
      )}

      {/* Bottom-Right Map Data Attribution */}
      <div className="absolute bottom-11 right-4 z-10 px-2.5 py-1 rounded-md bg-slate-950/80 border border-slate-800/80 text-[9px] font-mono text-slate-400 backdrop-blur-sm pointer-events-none">
        © Esri, Vantor • Copernicus DEM • Overture Maps • OSM • Google Open Buildings
      </div>

      {/* Compact Picked Real-Address & A -> B Route Card */}
      {(pickedAddress || routePointA || routePointB) && (
        <div className="absolute bottom-14 left-1/2 -translate-x-1/2 z-20 w-[26rem] max-w-[calc(100%-22rem)] bg-slate-950/92 backdrop-blur-xl border border-slate-700/80 rounded-xl shadow-2xl p-2.5 text-[11px] font-sans space-y-2">
          {pickedAddress && (
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                <MapPin className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold text-white truncate">{pickedAddress.title}</span>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[9px] font-mono ${
                        pickedAddress.source === 'OSM_LIVE'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-cyan-500/20 text-cyan-300'
                      }`}
                    >
                      {pickedAddress.source === 'OSM_LIVE' ? 'OSM Live' : 'OSM 40km²'}
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-400 truncate">{pickedAddress.subtitle}</div>
                  <div className="text-[10px] font-mono text-slate-300 mt-0.5">
                    {pickedAddress.lat.toFixed(5)}, {pickedAddress.lon.toFixed(5)} • cao ~
                    {pickedAddress.elevationM}m
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPickedAddress(null)}
                className="p-0.5 text-slate-400 hover:text-white rounded hover:bg-slate-800 shrink-0"
                title="Đóng ghim"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {pickedAddress && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() =>
                  copyText(`${pickedAddress.lat.toFixed(6)}, ${pickedAddress.lon.toFixed(6)}`, 'single')
                }
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-medium"
              >
                {copiedTag === 'single' ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    Đã copy
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3 text-cyan-400" />
                    Copy tọa độ
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => setRoutePointA(pickedAddress)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-cyan-950/80 hover:bg-cyan-900 border border-cyan-700/70 text-cyan-200 text-[10px] font-semibold"
              >
                Đặt điểm đi (A)
              </button>
              <button
                type="button"
                onClick={() => setRoutePointB(pickedAddress)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-950/80 hover:bg-emerald-900 border border-emerald-700/70 text-emerald-200 text-[10px] font-semibold"
              >
                Đặt điểm đến (B)
              </button>
            </div>
          )}

          {(routePointA || routePointB) && (
            <div className="pt-1.5 border-t border-slate-800 flex items-center justify-between gap-2 text-[10px]">
              <div className="min-w-0 text-slate-300 truncate">
                <span className="text-cyan-300 font-bold">A:</span> {routePointA?.title ?? '—'}{' '}
                <span className="text-slate-500">→</span>{' '}
                <span className="text-emerald-300 font-bold">B:</span> {routePointB?.title ?? '—'}
                {routeDistanceM !== null && (
                  <span className="ml-1.5 font-mono text-amber-300">
                    (
                    {routeDistanceM >= 1000
                      ? `${(routeDistanceM / 1000).toFixed(2)} km`
                      : `${Math.round(routeDistanceM)} m`}
                    )
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {routePointA && routePointB && (
                  <button
                    type="button"
                    onClick={() =>
                      copyText(
                        `A (${routePointA.title}): ${routePointA.lat.toFixed(6)}, ${routePointA.lon.toFixed(6)} | B (${routePointB.title}): ${routePointB.lat.toFixed(6)}, ${routePointB.lon.toFixed(6)}`,
                        'route'
                      )
                    }
                    className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 font-medium"
                  >
                    {copiedTag === 'route' ? 'Đã copy' : 'Copy A→B'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setRoutePointA(null);
                    setRoutePointB(null);
                  }}
                  className="px-1.5 py-0.5 rounded bg-slate-800/70 hover:bg-slate-700 text-slate-400 hover:text-white"
                  title="Xóa tuyến A→B"
                >
                  Xóa
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Bottom Interaction Hint */}
      <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 px-3 py-1 rounded-full bg-slate-950/80 border border-slate-800/90 text-[10px] font-mono text-slate-400 pointer-events-none backdrop-blur-sm">
        Kéo trái: Xoay 360° • Kéo phải: Dịch chuyển • Cuộn: Zoom • Click UAV theo dõi • Click bản đồ xem địa chỉ thật
      </div>
    </div>
  );
};
