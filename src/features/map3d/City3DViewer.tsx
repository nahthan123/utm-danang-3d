import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { useMonitoringStore } from '../../stores/useMonitoringStore';
import { useTacticalStore } from '../../stores/useTacticalStore';
import { ChevronDown, ChevronUp, Compass, Crosshair, Eye, Layers, Moon, Sun } from 'lucide-react';
import {
  ArticulatedUavHandle,
  buildArticulatedUav,
  buildDaNangCityEnvironment,
  createOrUpdateLabelSprite,
  wgs84ToThree,
} from './threeBuilders';
import { DaNangLodMapStreamer, LodMapStats, MapVisualTheme } from './lodMapStreamer';
import { clampCameraAndTarget } from './cameraConstraints';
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

  const { conflicts, previewedOption } = useTacticalStore();

  // Live refs accessible inside rAF without re-initializing WebGL
  const followRef = useRef(followSelected);
  const uavScaleModeRef = useRef<'ADAPTIVE_REAL' | 'HERO'>(uavScaleMode);
  const selectedIdRef = useRef(selectedUavId);
  const uavStatesRef = useRef(uavStates);
  const mapThemeRef = useRef<MapVisualTheme>(mapTheme);

  useEffect(() => {
    followRef.current = followSelected;
    uavScaleModeRef.current = uavScaleMode;
    selectedIdRef.current = selectedUavId;
    uavStatesRef.current = uavStates;
  }, [followSelected, uavScaleMode, selectedUavId, uavStates]);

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
      scene.background = new THREE.Color('#c8e4f8');
      scene.fog = new THREE.FogExp2('#c8e4f8', 0.000085);
      hemi.color.set('#f8fafc');
      hemi.groundColor.set('#64748b');
      hemi.intensity = 1.15;
      sun.color.set('#fffbeb');
      sun.intensity = 1.65;
      renderer.toneMappingExposure = 0.96;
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

    const camera = new THREE.PerspectiveCamera(50, width / height, 2, 24000);
    // Low oblique urban showcase angle right above Dragon Bridge & Han River (inside 20 km² HD LOD)
    camera.position.set(-480, 310, 580);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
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
    controls.maxDistance = 6200;
    controls.target.set(90, 55, -260);
    controls.update();
    controlsRef.current = controls;

    // Atmospheric Lighting
    const hemi = new THREE.HemisphereLight('#93c5fd', '#0f172a', 0.95);
    scene.add(hemi);
    hemiLightRef.current = hemi;

    const sun = new THREE.DirectionalLight('#f8fafc', 1.65);
    sun.position.set(1100, 1750, 750);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 100;
    sun.shadow.camera.far = 6500;
    const d = 2600;
    sun.shadow.camera.left = -d;
    sun.shadow.camera.right = d;
    sun.shadow.camera.top = d;
    sun.shadow.camera.bottom = -d;
    sun.shadow.bias = -0.0005;
    scene.add(sun);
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
    scene.add(zonesGroup, plansGroup, plannedGhostsGroup, tacticalGroup, uavLayerGroup);
    zonesGroupRef.current = zonesGroup;
    plansGroupRef.current = plansGroup;
    plannedGhostsGroupRef.current = plannedGhostsGroup;
    tacticalGroupRef.current = tacticalGroup;
    uavLayerGroupRef.current = uavLayerGroup;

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
    };
    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);

    // Smooth 60fps Animation Loop
    let rafId = 0;
    let lastTime = performance.now();
    const prevFollowPos = new THREE.Vector3();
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

        // Distance-adaptive 3D scale: true-to-life (~1.2x) up close, clear tactical size from afar
        const camDist = camera.position.distanceTo(entry.visualPos);
        const targetScale =
          uavScaleModeRef.current === 'ADAPTIVE_REAL'
            ? Math.min(26, Math.max(1.2, (camDist - 25) * 0.022 + 1.2))
            : Math.min(34, Math.max(8, camDist * 0.027));
        entry.handle.root.scale.setScalar(targetScale);

        // Sync vertical drop-line, ground halo ring & floating label height
        const groundY = lodStreamer.getGroundElevationAt(entry.visualPos.x, entry.visualPos.z);
        const linePositions = entry.dropLine.geometry.attributes.position as THREE.BufferAttribute;
        linePositions.setXYZ(0, entry.visualPos.x, entry.visualPos.y, entry.visualPos.z);
        linePositions.setXYZ(1, entry.visualPos.x, groundY + 0.4, entry.visualPos.z);
        linePositions.needsUpdate = true;

        entry.groundRing.position.set(entry.visualPos.x, groundY + 0.6, entry.visualPos.z);
        const ringPulse = 1 + pulse * 0.16;
        entry.groundRing.scale.set(ringPulse, ringPulse, 1);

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
            const delta = entry.visualPos.clone().sub(prevFollowPos);
            camera.position.add(delta);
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
      lodStreamer.update(camera, controls.target, now);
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
          mat.forEach((m) => m.dispose());
        } else if (mat) {
          mat.dispose();
        }
      });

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

  // 5. Render Planned 4D Flight Corridors, Waypoint Beacons & Periodic Time Samples
  useEffect(() => {
    const group = plansGroupRef.current;
    if (!group) return;

    clearThreeGroup(group);

    if (!showPlans) return;

    Object.values(flightPlans).forEach((plan) => {
      if (plan.status === 'CANCELLED' || plan.status === 'COMPLETED') return;
      const color = plan.color || '#06b6d4';
      const pts = plan.waypoints.map((wp) => wgs84ToThree(wp.latitude, wp.longitude, wp.altitude_m));
      if (pts.length < 2) return;

      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
      const lineMat = new THREE.LineDashedMaterial({
        color,
        dashSize: 28,
        gapSize: 14,
        transparent: true,
        opacity: 0.85,
      });
      const line = new THREE.Line(lineGeo, lineMat);
      line.computeLineDistances();
      group.add(line);

      const wpGeo = new THREE.SphereGeometry(7.5, 10, 10);
      const wpMat = new THREE.MeshBasicMaterial({ color });
      const poleMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.35 });

      pts.forEach((p) => {
        const sphere = new THREE.Mesh(wpGeo, wpMat);
        sphere.position.copy(p);
        group.add(sphere);

        const poleGeo = new THREE.BufferGeometry().setFromPoints([p, new THREE.Vector3(p.x, 1, p.z)]);
        group.add(new THREE.Line(poleGeo, poleMat));
      });

      const samples = sampleFlightPlanTrajectory(plan, sampleIntervalSec);
      if (samples.length > 2) {
        const tickGeo = new THREE.SphereGeometry(4.5, 8, 8);
        const tickMat = new THREE.MeshBasicMaterial({ color: '#f59e0b', transparent: true, opacity: 0.8 });
        samples.slice(1, -1).forEach((s) => {
          const tick = new THREE.Mesh(tickGeo, tickMat);
          tick.position.copy(wgs84ToThree(s.latitude, s.longitude, s.altitude_m));
          group.add(tick);
        });
      }

      const isPlanHighlighted =
        plan.plan_id === selectedPlanId ||
        Object.values(uavStates).some(
          (u) =>
            u.flight_plan_id === plan.plan_id ||
            u.uav_id === plan.uav_id ||
            (Boolean(plan.callsign) && (plan.callsign === u.uav_id || plan.callsign === u.callsign))
        );
      if (isPlanHighlighted) {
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
      }
    });
  }, [flightPlans, showPlans, sampleIntervalSec, selectedPlanId, uavStates]);

  // 5b. Render Expected 4D Planned Position Ghost Markers P_plan(t)
  const effectiveTimeMs = Date.parse(inspectTimeUtc || (mode === 'DEMO' ? simClockIso : wallClockIso));
  useEffect(() => {
    const group = plannedGhostsGroupRef.current;
    if (!group) return;

    clearThreeGroup(group);

    if (!showPlans || !showPlannedGhosts || !Number.isFinite(effectiveTimeMs)) return;

    const selectedUav = selectedUavId ? uavStates[selectedUavId] : undefined;
    const focusedPlanId =
      selectedPlanId ||
      selectedUav?.flight_plan_id ||
      (selectedUav
        ? Object.values(flightPlans).find(
            (p) =>
              p.status !== 'CANCELLED' &&
              p.status !== 'COMPLETED' &&
              (p.uav_id === selectedUav.uav_id ||
                (Boolean(p.callsign) && (p.callsign === selectedUav.uav_id || p.callsign === selectedUav.callsign)))
          )?.plan_id
        : undefined);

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
  }, [flightPlans, showPlans, showPlannedGhosts, effectiveTimeMs, selectedPlanId, selectedUavId, uavStates]);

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
          new THREE.RingGeometry(14, 20, 28),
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

      // Live Trail Geometry
      entry.trailLine.visible = showTrails && uav.trail.length > 1;
      if (entry.trailLine.visible) {
        const trailPts = uav.trail.map((pt) =>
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

  const activeUavs = Object.values(uavStates);

  return (
    <div className="relative w-full h-full overflow-hidden select-none bg-[#07101f]">
      {/* WebGL Three.js Canvas Mount */}
      <div ref={containerRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

      {/* Top-Left Compact 3D Airspace HUD (shown only when left flight list is collapsed) */}
      {!leftPanelOpen && (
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
          onClick={() => flyCameraPreset(new THREE.Vector3(620, 240, 480), new THREE.Vector3(1180, 35, 120))}
          className="flex items-center justify-center gap-1.5 py-1.5 px-2 text-[11px] font-semibold text-amber-300 bg-amber-950/50 hover:bg-amber-900/60 rounded border border-amber-600/60 transition-all"
        >
          <Layers className="w-3.5 h-3.5" />
          Khu 3D Thực (20 km² HD)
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

      {/* Bottom Interaction Hint */}
      <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 px-3 py-1 rounded-full bg-slate-950/80 border border-slate-800/90 text-[10px] font-mono text-slate-400 pointer-events-none backdrop-blur-sm">
        Kéo trái: Xoay 360° • Kéo phải: Dịch chuyển • Cuộn: Zoom • Click UAV để theo dõi
      </div>
    </div>
  );
};
