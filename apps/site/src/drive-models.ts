import * as T from "three";
import { transformedGeometry } from "./figure-geometry";
import { figureCanvas } from "./figure-canvas";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

export interface DriveModel {
  root: T.Group;
  update: (time: number) => void;
  dispose: () => void;
}

export function batchAssemblies(assemblies: T.Group[]) {
  const moving = new Set(assemblies.slice(1));
  const originals = new Set<T.BufferGeometry>();
  assemblies[0].updateMatrixWorld(true);
  for (const assembly of assemblies) {
    const inverse = assembly.matrixWorld.clone().invert();
    const batches = new Map<
      string,
      { material: T.Material; cast: boolean; receive: boolean; geometries: T.BufferGeometry[] }
    >();
    const meshes: T.Mesh[] = [];
    const visit = (object: T.Object3D) => {
      if (object !== assembly && moving.has(object as T.Group)) return;
      if (object instanceof T.Mesh && !Array.isArray(object.material)) meshes.push(object);
      object.children.forEach(visit);
    };
    visit(assembly);
    for (const mesh of meshes) {
      const material = mesh.material as T.Material;
      const key = `${material.uuid}:${mesh.castShadow}:${mesh.receiveShadow}`;
      const batch = batches.get(key) ?? {
        material,
        cast: mesh.castShadow,
        receive: mesh.receiveShadow,
        geometries: [],
      };
      const geometry = transformedGeometry(
        mesh.geometry,
        new T.Matrix4().multiplyMatrices(inverse, mesh.matrixWorld),
      );
      batch.geometries.push(geometry);
      batches.set(key, batch);
      originals.add(mesh.geometry);
      mesh.removeFromParent();
    }
    for (const batch of batches.values()) {
      const mesh = new T.Mesh(mergeGeometries(batch.geometries)!, batch.material);
      mesh.castShadow = batch.cast;
      mesh.receiveShadow = batch.receive;
      assembly.add(mesh);
      batch.geometries.forEach((geometry) => geometry.dispose());
    }
  }
  originals.forEach((geometry) => geometry.dispose());
}

export function workshop() {
  const root = new T.Group();
  const textures: T.Texture[] = [];
  const materials: T.Material[] = [];
  const metal = (color: number, roughness = 0.3, metalness = 1) => {
    const material = new T.MeshStandardMaterial({ color, roughness, metalness });
    materials.push(material);
    return material;
  };
  const silver = metal(0xc4cbd2, 0.27);
  const bright = metal(0xe6ebef, 0.2);
  const steel = metal(0x57616b, 0.34);
  const dark = metal(0x242a30, 0.48, 0.75);
  const cast = metal(0x1b403a, 0.42, 0.5);
  const brass = metal(0xd3984e, 0.28);
  // Cut faces carry drafting hatch, the way a sectioned part is drawn in a manual.
  const hatch = figureCanvas(128, 128);
  const hatchContext = hatch.getContext("2d")!;
  hatchContext.fillStyle = "#d73a20";
  hatchContext.fillRect(0, 0, 128, 128);
  hatchContext.strokeStyle = "#802314";
  hatchContext.lineWidth = 2.5;
  for (let offset = -128; offset <= 128; offset += 16) {
    hatchContext.beginPath();
    hatchContext.moveTo(offset, 128);
    hatchContext.lineTo(offset + 128, 0);
    hatchContext.stroke();
  }
  const hatchTexture = new T.CanvasTexture(hatch);
  hatchTexture.colorSpace = T.SRGBColorSpace;
  hatchTexture.wrapS = hatchTexture.wrapT = T.RepeatWrapping;
  hatchTexture.repeat.set(1.6, 1.6);
  hatchTexture.anisotropy = 4;
  textures.push(hatchTexture);
  const section = new T.MeshStandardMaterial({
    map: hatchTexture,
    roughness: 0.55,
    metalness: 0.25,
    side: T.DoubleSide,
  });
  materials.push(section);

  const mesh = (
    geometry: T.BufferGeometry,
    material: T.Material,
    parent: T.Object3D = root,
    position = [0, 0, 0],
  ) => {
    const part = new T.Mesh(geometry, material);
    part.position.set(position[0], position[1], position[2]);
    part.castShadow = true;
    part.receiveShadow = true;
    parent.add(part);
    return part;
  };
  const box = (
    size: number[],
    pos: number[],
    material = silver,
    parent: T.Object3D = root,
    radius = 0.035,
  ) =>
    mesh(
      new RoundedBoxGeometry(size[0], size[1], size[2], 1, Math.min(radius, Math.min(...size) / 3)),
      material,
      parent,
      pos,
    );
  const cylinder = (
    radius: number,
    height: number,
    pos: number[],
    material = silver,
    parent: T.Object3D = root,
    top = radius,
    segments = radius < 0.08 ? 12 : 40,
  ) => mesh(new T.CylinderGeometry(top, radius, height, segments), material, parent, pos);
  const ring = (
    radius: number,
    tube: number,
    pos: number[],
    material = silver,
    parent: T.Object3D = root,
  ) => {
    const part = mesh(
      new T.TorusGeometry(radius, tube, 6, radius < 0.1 ? 16 : radius < 0.4 ? 40 : 72),
      material,
      parent,
      pos,
    );
    part.rotation.x = Math.PI / 2;
    return part;
  };
  const bolt = (pos: number[], size = 0.045, parent: T.Object3D = root) => {
    const head = cylinder(size, size * 0.65, pos, bright, parent, size, 6);
    const socket = mesh(new T.CylinderGeometry(size * 0.47, size * 0.47, 0.006, 6), dark, head, [
      0,
      size * 0.34,
      0,
    ]);
    socket.castShadow = false;
  };
  const dispose = () => {
    const geometries = new Set<T.BufferGeometry>();
    root.traverse((object) => {
      if (object instanceof T.Mesh) geometries.add(object.geometry);
    });
    geometries.forEach((geometry) => geometry.dispose());
    materials.forEach((material) => material.dispose());
    textures.forEach((texture) => texture.dispose());
  };
  return {
    root,
    metal,
    silver,
    bright,
    steel,
    dark,
    cast,
    brass,
    section,
    mesh,
    box,
    cylinder,
    ring,
    bolt,
    dispose,
  };
}

interface GearSpec {
  teeth: number;
  inner: number;
  outer: number;
  height: number;
  cone: number;
  twist?: number;
  bore?: number;
  thickness?: number;
}

/** Tapered teeth between two radii, chamfered, lifted onto the pitch cone
 * and swept slightly so the gear reads as a spiral bevel. The axis is +y. */
function bevelTeeth({ teeth, inner, outer, height, cone, twist = 0 }: GearSpec) {
  const pitch = (Math.PI * 2) / teeth;
  const half = pitch * 0.24;
  const at = (radius: number, angle: number) =>
    new T.Vector2(Math.cos(angle) * radius, Math.sin(angle) * radius);
  const shapes = Array.from({ length: teeth }, (_, i) => {
    const a = i * pitch;
    const mid = (inner + outer) / 2;
    const start = at(inner, a - half);
    const tooth = new T.Shape();
    tooth.moveTo(start.x, start.y);
    const edge = (r: number, angle: number, rEnd: number, endAngle: number) => {
      const control = at(r, angle);
      const end = at(rEnd, endAngle);
      tooth.quadraticCurveTo(control.x, control.y, end.x, end.y);
    };
    edge(mid, a - half + twist * 0.15, outer, a - half + twist);
    const tip = at(outer, a + half + twist);
    tooth.lineTo(tip.x, tip.y);
    edge(mid, a + half + twist * 0.15, inner, a + half);
    tooth.closePath();
    return tooth;
  });
  const chamfer = Math.min(height * 0.22, half * inner * 0.45);
  const geometry = new T.ExtrudeGeometry(shapes, {
    depth: height,
    curveSegments: 3,
    bevelEnabled: true,
    bevelThickness: chamfer,
    bevelSize: chamfer,
    bevelOffset: -chamfer,
    bevelSegments: 1,
  });
  const position = geometry.getAttribute("position");
  const slope = Math.tan(cone);
  for (let i = 0; i < position.count; i++) {
    const radius = Math.hypot(position.getX(i), position.getY(i));
    position.setZ(i, position.getZ(i) + (outer - radius) * slope);
  }
  geometry.rotateX(-Math.PI / 2);
  geometry.computeVertexNormals();
  return geometry;
}

export function createDifferential(): DriveModel {
  const w = workshop();
  const {
    root,
    silver,
    bright,
    steel,
    dark,
    cast,
    brass,
    section,
    mesh,
    box,
    cylinder,
    ring,
    bolt,
  } = w;
  const axisX = new T.Group();
  axisX.rotation.z = -Math.PI / 2;
  root.add(axisX);

  const profile = new T.SplineCurve(
    [
      [0.5, -1.28],
      [0.64, -1.08],
      [1.18, -0.84],
      [1.5, -0.52],
      [1.58, -0.18],
      [1.5, 0.14],
      [1.18, 0.46],
      [0.74, 0.78],
      [0.62, 1.06],
      [0.5, 1.28],
    ].map(([r, h]) => new T.Vector2(r, h)),
  ).getPoints(24);
  const wall = 0.13;
  const inside = profile.map((point, i) => {
    const before = profile[Math.max(0, i - 1)],
      after = profile[Math.min(profile.length - 1, i + 1)];
    const normal = new T.Vector2(after.y - before.y, before.x - after.x).normalize();
    return point.clone().addScaledVector(normal, -wall);
  });
  const housing = new T.Group();
  axisX.add(housing);
  const sweep = Math.PI * 1.29;
  // Each run is one smooth stretch of a counter-clockwise profile; runs meet at hard edges.
  const turned = (runs: T.Vector2[][]) => {
    for (const run of runs) mesh(new T.LatheGeometry(run, 64, 0, sweep), cast, housing);
    const outline = new T.Shape(runs.flatMap((run) => run.slice(0, -1)));
    for (const angle of [0, sweep]) {
      const face = mesh(new T.ShapeGeometry(outline, 24), section, housing);
      face.rotation.y = angle - Math.PI / 2;
      face.castShadow = false;
    }
  };
  const last = profile.length - 1;
  turned([profile, [profile[last], inside[last]], [...inside].reverse(), [inside[0], profile[0]]]);
  for (let i = 0; i < 8; i++) {
    const angle = ((i + 0.5) * sweep) / 8;
    const rib = new T.LatheGeometry(profile, 4, angle - 0.055, 0.11);
    const vertices = rib.getAttribute("position");
    for (let j = 0; j < vertices.count; j++) {
      const along = (j % profile.length) / (profile.length - 1);
      const across = Math.floor(j / profile.length) / 4;
      const point = profile[j % profile.length];
      const lift = 0.11 * Math.sin(along * Math.PI) * Math.sin(across * Math.PI) - 0.005;
      const scale = 1 + lift / point.x;
      vertices.setXYZ(j, vertices.getX(j) * scale, point.y, vertices.getZ(j) * scale);
    }
    rib.computeVertexNormals();
    mesh(rib, cast, housing);
  }
  // The two housing halves bolt together at a flange just behind the crown wheel.
  const flange = [
    [1.44, 0.08],
    [1.66, 0.08],
    [1.66, 0.2],
    [1.44, 0.2],
  ].map(([r, h]) => new T.Vector2(r, h));
  turned(flange.map((point, i) => [point, flange[(i + 1) % flange.length]]));
  for (let i = 1; i < 12; i++) {
    const a = (i * sweep) / 12;
    bolt([Math.sin(a) * 1.56, 0.23, Math.cos(a) * 1.56], 0.045, housing);
  }

  // Output shafts and bearing races share the differential axis.
  for (const sign of [-1, 1]) {
    cylinder(0.19, 1.45, [0, sign * 1.45, 0], steel, axisX);
    cylinder(0.43, 0.31, [0, sign * 0.97, 0], dark, axisX);
    ring(0.382, 0.032, [0, sign * 1.135, 0], silver, axisX);
    ring(0.285, 0.032, [0, sign * 1.135, 0], brass, axisX);
    cylinder(0.25, 0.18, [0, sign * 1.22, 0], steel, axisX);
    ring(0.224, 0.026, [0, sign * 1.31, 0], bright, axisX);
    for (let i = 0; i < 12; i++) {
      const a = (i * Math.PI) / 6;
      mesh(new T.SphereGeometry(0.047, 10, 8), bright, axisX, [
        Math.cos(a) * 0.337,
        sign * 1.15,
        Math.sin(a) * 0.337,
      ]);
    }
    const flange = new T.Shape();
    flange.absarc(0, 0, 0.38, 0, Math.PI * 2, false);
    for (let j = 0; j < 4; j++) {
      const angle = (j * Math.PI) / 2 + Math.PI / 4;
      const bore = new T.Path();
      bore.absarc(Math.cos(angle) * 0.276, Math.sin(angle) * 0.276, 0.055, 0, Math.PI * 2, true);
      flange.holes.push(bore);
    }
    const coupling = new T.ExtrudeGeometry(flange, {
      depth: 0.09,
      bevelEnabled: true,
      bevelSize: 0.012,
      bevelThickness: 0.012,
      bevelSegments: 1,
      curveSegments: 12,
    });
    mesh(coupling.rotateX(-Math.PI / 2), silver, axisX, [0, sign * 2.13 - 0.045, 0]);
    cylinder(0.22, 0.068, [0, sign * 2.205, 0], steel, axisX);
    ring(0.188, 0.018, [0, sign * 2.24, 0], brass, axisX);
    cylinder(0.128, 0.012, [0, sign * 2.24, 0], dark, axisX, 0.128, 6);
    for (let i = 0; i < 16; i++) {
      const a = (i * Math.PI) / 8;
      const spline = box(
        [0.035, 0.3, 0.035],
        [Math.cos(a) * 0.195, sign * 1.89, Math.sin(a) * 0.195],
        bright,
        axisX,
        0.005,
      );
      spline.rotation.y = -a;
    }
  }

  const gear = (parent: T.Object3D, position: number[], spec: GearSpec, body = silver) => {
    const group = new T.Group();
    group.position.set(position[0], position[1], position[2]);
    parent.add(group);
    const { inner, outer, cone, bore = inner * 0.45, thickness = 0.12 } = spec;
    const rise = (outer - inner) * Math.tan(cone);
    mesh(
      new T.LatheGeometry(
        [
          [bore, -thickness],
          [outer, -thickness],
          [outer, 0],
          [inner, rise],
          [bore, rise],
          [bore, -thickness],
        ].map(([r, h]) => new T.Vector2(r, h)),
        72,
      ),
      body,
      group,
    );
    mesh(bevelTeeth(spec), bright, group);
    return group;
  };

  const carrier = new T.Group();
  axisX.add(carrier);
  // A 41:11 crown and pinion: a 3.73 final drive.
  gear(
    carrier,
    [0, -0.34, 0],
    {
      teeth: 41,
      inner: 0.86,
      outer: 1.2,
      height: 0.1,
      cone: 0.12,
      twist: 0.15,
      bore: 0.47,
      thickness: 0.1,
    },
    brass,
  );
  ring(0.805, 0.024, [0, -0.302, 0], bright, carrier);
  for (let i = 0; i < 12; i++) {
    const a = (i * Math.PI) / 6;
    bolt([Math.cos(a) * 0.745, -0.29, Math.sin(a) * 0.745], 0.04, carrier);
  }
  for (const y of [-0.43, 0.44]) {
    const web = new T.Shape();
    web.absarc(0, 0, 0.69, 0, Math.PI * 2, false);
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 2;
      const opening = new T.Path();
      opening.absarc(Math.cos(a) * 0.445, Math.sin(a) * 0.445, 0.146, 0, Math.PI * 2, true);
      web.holes.push(opening);
    }
    const plate = new T.ExtrudeGeometry(web, {
      depth: 0.08,
      bevelEnabled: true,
      bevelSize: 0.012,
      bevelThickness: 0.012,
      bevelSegments: 1,
      curveSegments: 12,
    });
    mesh(plate.rotateX(-Math.PI / 2), steel, carrier, [0, y - 0.04, 0]);
    cylinder(0.25, 0.14, [0, y, 0], silver, carrier);
    ring(0.25, 0.026, [0, y + Math.sign(y) * 0.065, 0], brass, carrier);
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      bolt([Math.cos(a) * 0.62, y + 0.055, Math.sin(a) * 0.62], 0.047, carrier);
    }
  }
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    const bridge = box(
      [0.15, 0.85, 0.18],
      [Math.cos(a) * 0.53, 0, Math.sin(a) * 0.53],
      steel,
      carrier,
      0.06,
    );
    bridge.rotation.y = -a;
  }
  const sideGear = {
    teeth: 16,
    inner: 0.17,
    outer: 0.36,
    height: 0.07,
    cone: Math.PI / 4,
    thickness: 0.08,
  };
  gear(carrier, [0, -0.26, 0], sideGear);
  gear(carrier, [0, 0.26, 0], sideGear).rotation.z = Math.PI;
  const cross = cylinder(0.06, 1.0, [0, 0, 0], bright, carrier);
  cross.rotation.z = Math.PI / 2;
  const spiderGear = {
    teeth: 10,
    inner: 0.1,
    outer: 0.22,
    height: 0.06,
    cone: Math.PI / 4,
    thickness: 0.07,
  };
  gear(carrier, [0.3, 0, 0], spiderGear, brass).rotation.z = Math.PI / 2;
  gear(carrier, [-0.3, 0, 0], spiderGear, brass).rotation.z = -Math.PI / 2;

  const input = new T.Group();
  input.rotation.x = Math.PI / 2;
  input.position.set(-0.1, -0.12, 0);
  root.add(input);
  const nose = [
    [0.58, 1.05],
    [0.53, 1.22],
    [0.39, 1.48],
    [0.36, 1.7],
    [0.39, 1.73],
    [0.39, 1.8],
    [0.24, 1.8],
  ];
  mesh(
    new T.LatheGeometry(
      nose.map(([r, y]) => new T.Vector2(r, y)),
      48,
    ),
    cast,
    input,
  );
  ring(0.35, 0.04, [0, 1.8, 0], silver, input);
  ring(0.364, 0.018, [0, 1.65, 0], brass, input);
  const shaft = new T.Group();
  input.add(shaft);
  gear(shaft, [0, 0.92, 0], {
    teeth: 11,
    inner: 0.12,
    outer: 0.3,
    height: 0.08,
    cone: 0.6,
    twist: -0.1,
    thickness: 0.1,
  }).rotation.z = Math.PI;
  cylinder(0.16, 1.15, [0, 1.72, 0], bright, shaft);
  cylinder(0.28, 0.12, [0, 1.9, 0], steel, shaft);
  for (const x of [-0.19, 0.19]) box([0.12, 0.38, 0.18], [x, 2.28, 0], silver, shaft);
  const universal = cylinder(0.08, 0.54, [0, 2.4, 0], steel, shaft);
  universal.rotation.z = Math.PI / 2;
  for (const x of [-0.235, 0.235]) {
    const cup = cylinder(0.113, 0.075, [x, 2.4, 0], brass, shaft);
    cup.rotation.z = Math.PI / 2;
  }
  const crossJoint = cylinder(0.08, 0.45, [0, 2.4, 0], bright, shaft);
  crossJoint.rotation.x = Math.PI / 2;
  for (const z of [-0.18, 0.18]) box([0.17, 0.38, 0.11], [0, 2.54, z], silver, shaft);
  cylinder(0.24, 0.75, [0, 3.0, 0], steel, shaft);
  ring(0.24, 0.025, [0, 2.68, 0], bright, shaft);
  for (const y of [2.76, 3.29]) ring(0.24, 0.016, [0, y, 0], brass, shaft);
  cylinder(0.34, 0.1, [0, 3.42, 0], silver, shaft);
  cylinder(0.19, 0.02, [0, 3.48, 0], dark, shaft);
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    bolt([Math.cos(a) * 0.27, 3.49, Math.sin(a) * 0.27], 0.035, shaft);
  }
  batchAssemblies([root, carrier, shaft]);
  return {
    root,
    update: (time) => {
      carrier.rotation.y = (time * Math.PI * 2) / 12;
      shaft.rotation.y = (-carrier.rotation.y * 41) / 11;
    },
    dispose: w.dispose,
  };
}
