import { buildWorldLayout } from "@aqt/gallery-layout";
import * as THREE from "three";
import { expect, test } from "vite-plus/test";

import { INSPECT_FIT, pointAlong, polyline, viewPose } from "./camera-path";

test("a path is walked at even speed through its corners and stops at its end", () => {
  const path = polyline([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(3, 0, 0),
    new THREE.Vector3(3, 0, 1),
  ]);
  const at = (distance: number) => pointAlong(path, distance, new THREE.Vector3()).toArray();
  expect(at(1.5)).toEqual([1.5, 0, 0]);
  expect(at(3.5)[0]).toBeCloseTo(3);
  expect(at(3.5)[2]).toBeCloseTo(0.5);
  expect(at(99)).toEqual([3, 0, 1]);
});

test("framing a huge canvas keeps the camera in the room, facing the work", () => {
  const world = buildWorldLayout({
    rooms: [
      {
        id: "r",
        name: "Room",
        layout: null,
        artworks: [{ id: "a", dimensions: "500 × 900 cm", imageWidth: null, imageHeight: null }],
      },
    ],
  });
  const [painting] = world.paintings;
  const [room] = world.rooms;
  if (!painting || !room) throw new Error("no layout");
  const { position, quaternion } = viewPose(
    new THREE.PerspectiveCamera(70, 1.6),
    world,
    painting,
    INSPECT_FIT,
  );
  expect(position.x).toBeGreaterThan(room.minX);
  expect(position.x).toBeLessThan(room.maxX);
  expect(position.z).toBeGreaterThan(room.minZ);
  expect(position.z).toBeLessThan(room.maxZ);
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion);
  expect(forward.dot(new THREE.Vector3(...painting.normal))).toBeCloseTo(-1);
});
