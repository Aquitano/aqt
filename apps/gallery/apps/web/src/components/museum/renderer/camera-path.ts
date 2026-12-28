import {
  type PaintingLayout,
  PLAYER_RADIUS,
  type RoomLayout3D,
  WALL_THICKNESS,
  type WorldLayout,
} from "@aqt/gallery-layout";
import * as THREE from "three";

const WALK_INSET = WALL_THICKNESS + PLAYER_RADIUS;

export type Pose = { position: THREE.Vector3; quaternion: THREE.Quaternion };

/** The fractions of the viewport a framed canvas fills, and how far `side`
 * shifts it left to leave room for a panel. */
type ViewFit = { fitH: number; fitV: number; side: number };
/** Leaves the right of the viewport to the info panel. */
export const INSPECT_FIT: ViewFit = { fitH: 0.52, fitV: 0.78, side: 0.16 };
/** Centered, and a touch fuller than the inspect view. */
export const TOUR_FIT: ViewFit = { fitH: 0.62, fitV: 0.74, side: 0 };

export function clampIntoRoom(room: RoomLayout3D, x: number, z: number) {
  return {
    x: THREE.MathUtils.clamp(x, room.minX + WALK_INSET, room.maxX - WALK_INSET),
    z: THREE.MathUtils.clamp(z, room.minZ + WALK_INSET, room.maxZ - WALK_INSET),
  };
}

/** The camera pose that frames a painting head-on from inside its room. */
export function viewPose(
  camera: THREE.Camera,
  world: WorldLayout,
  painting: PaintingLayout,
  fit: ViewFit,
): Pose {
  const { fov, aspect } = camera as THREE.PerspectiveCamera;
  const p = new THREE.Vector3(...painting.position);
  const n = new THREE.Vector3(...painting.normal);
  const tanV = Math.tan(THREE.MathUtils.degToRad(fov) / 2);
  const tanH = tanV * aspect;
  const distV = painting.height / 2 / (tanV * fit.fitV);
  const distH = painting.width / 2 / (tanH * fit.fitH);
  let dist = Math.max(distV, distH, 1.15) + 0.12;

  const room = world.rooms[painting.roomIndex];
  if (room) {
    if (Math.abs(n.x) > 1e-6) {
      const toWall = n.x > 0 ? room.maxX - WALK_INSET - p.x : p.x - (room.minX + WALK_INSET);
      dist = Math.min(dist, toWall / Math.abs(n.x));
    }
    if (Math.abs(n.z) > 1e-6) {
      const toWall = n.z > 0 ? room.maxZ - WALK_INSET - p.z : p.z - (room.minZ + WALK_INSET);
      dist = Math.min(dist, toWall / Math.abs(n.z));
    }
    dist = Math.max(dist, PLAYER_RADIUS);
  }

  const right = n.clone().negate().cross(camera.up).normalize();
  const sideShift = Math.min(2 * dist * tanH * fit.side, painting.width);
  const lookAt = p.addScaledVector(right, sideShift);
  const position = lookAt.clone().addScaledVector(n, dist);
  if (room) Object.assign(position, clampIntoRoom(room, position.x, position.z));
  return {
    position,
    quaternion: new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().lookAt(position, lookAt, camera.up),
    ),
  };
}

export function polyline(points: THREE.Vector3[]) {
  const path = new THREE.CurvePath<THREE.Vector3>();
  points.slice(1).forEach((point, i) => {
    path.add(new THREE.LineCurve3(points[i], point));
  });
  return path;
}

/** The point `distance` metres along a path, clamped to its ends. */
export function pointAlong(
  path: THREE.CurvePath<THREE.Vector3>,
  distance: number,
  out: THREE.Vector3,
) {
  const total = path.getLength();
  return path.getPoint(total > 0 ? Math.min(distance / total, 1) : 1, out);
}
