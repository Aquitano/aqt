import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import type { CuratedKind } from "@/components/museum/types";
import { type RouterOutputs, useTRPC } from "@/utils/trpc";

import { reorder } from "./reorder";
import type { ArtworkCard } from "./types";

type Exhibition = RouterOutputs["exhibitions"]["mine"][number];
type Room = Exhibition["rooms"][number];
type Placement = Room["placements"][number];
export type LintReport = RouterOutputs["exhibitions"]["lint"];

export type PlacementPatch = Partial<Pick<Placement, "wall" | "wallOffset" | "scale">>;

/** An archive work together with how it hangs, as the layout engine reads it. */
export type HungArtwork = ArtworkCard &
  Required<PlacementPatch> & { imageWidth: number | null; imageHeight: number | null };

export type RoomView = Pick<Room, "id" | "name" | "description" | "layout"> & {
  artworks: HungArtwork[];
  /** Lint findings about this room, e.g. an over-packed wall. */
  warnings: LintReport["findings"];
};

export type CuratedExhibition = Exhibition & { kind: CuratedKind };

export function isCurated(e: Exhibition): e is CuratedExhibition {
  return e.kind !== "personal";
}

export type ExhibitionCuration = ReturnType<typeof useExhibitionCuration>;

/** Everything the studio reads and writes about one exhibition. Changes to a
 * hang go into the query cache at once and are saved behind it. */
export function useExhibitionCuration(exhibitionId: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const mineOptions = trpc.exhibitions.mine.queryOptions();
  const mine = useQuery(mineOptions);
  const archive = useQuery(trpc.artworks.list.queryOptions({ scope: "all" }));

  const updateMut = useMutation(trpc.exhibitions.update.mutationOptions());
  const deleteMut = useMutation(trpc.exhibitions.delete.mutationOptions());
  const createRoomMut = useMutation(trpc.exhibitions.createRoom.mutationOptions());
  const updateRoomMut = useMutation(trpc.exhibitions.updateRoom.mutationOptions());
  const deleteRoomMut = useMutation(trpc.exhibitions.deleteRoom.mutationOptions());
  const reorderRoomsMut = useMutation(trpc.exhibitions.reorderRooms.mutationOptions());
  const setRoomArtworksMut = useMutation(trpc.exhibitions.setRoomArtworks.mutationOptions());
  const setRoomPlacementsMut = useMutation(trpc.exhibitions.setRoomPlacements.mutationOptions());
  // Saving a wall placement leaves the studio usable, so it isn't listed.
  const busy = [
    updateMut,
    deleteMut,
    createRoomMut,
    updateRoomMut,
    deleteRoomMut,
    reorderRoomsMut,
    setRoomArtworksMut,
  ].some((mutation) => mutation.isPending);

  const exhibition = mine.data?.filter(isCurated).find((e) => e.id === exhibitionId) ?? null;
  const lint = useQuery({
    ...trpc.exhibitions.lint.queryOptions({ exhibitionId }),
    enabled: exhibition !== null,
    // Advisory: a failed check shows no findings rather than an error toast.
    meta: { suppressErrorToast: true },
  });

  const archiveById = new Map(archive.data?.map((a) => [a.id, a]));
  const rooms: RoomView[] = (exhibition?.rooms ?? []).map((room) => ({
    ...room,
    artworks: room.placements.flatMap(({ artworkId, wall, wallOffset, scale }) => {
      const artwork = archiveById.get(artworkId);
      if (!artwork) return [];
      const { width: imageWidth, height: imageHeight } = artwork;
      return { ...artwork, imageWidth, imageHeight, wall, wallOffset, scale };
    }),
    // The studio already shows that a room is empty.
    warnings: (lint.data?.findings ?? []).filter(
      (f) => f.roomId === room.id && f.code !== "empty_room" && f.level !== "info",
    ),
  }));
  const placedIds = new Set(
    exhibition?.rooms.flatMap((room) => room.placements.map((p) => p.artworkId)),
  );

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries(trpc.exhibitions.pathFilter()),
      queryClient.invalidateQueries(trpc.artworks.pathFilter()),
    ]);

  /** Show a room's new hang, then save it. If that fails, the refetch brings
   * the server's hang back and the global handler shows the error. */
  const editHang = async (
    roomId: string,
    change: (placements: Placement[]) => Placement[],
    save: (placements: Placement[]) => Promise<unknown>,
  ) => {
    await queryClient.cancelQueries(mineOptions);
    const exhibitions = queryClient.getQueryData(mineOptions.queryKey) ?? [];
    const room = exhibitions.flatMap((e) => e.rooms).find((r) => r.id === roomId);
    if (!room) return;
    const placements = change(room.placements);
    queryClient.setQueryData(
      mineOptions.queryKey,
      exhibitions.map((e) => ({
        ...e,
        rooms: e.rooms.map((r) => (r.id === roomId ? { ...r, placements } : r)),
      })),
    );
    await save(placements).catch(() => {});
    // A refetch now would briefly undo a later edit that is still saving.
    if (queryClient.isMutating({ mutationKey: trpc.exhibitions.pathKey() }) === 0) await refresh();
  };

  const rehang = (roomId: string, change: (artworkIds: string[]) => string[]) =>
    void editHang(
      roomId,
      (placements) => {
        const byId = new Map(placements.map((p) => [p.artworkId, p]));
        return change([...byId.keys()]).map((artworkId, position) => ({
          ...(byId.get(artworkId) ?? {
            artworkId,
            wall: null,
            wallOffset: null,
            scale: null,
            note: null,
          }),
          position,
        }));
      },
      (placements) =>
        setRoomArtworksMut.mutateAsync({
          roomId,
          artworkIds: placements.map((p) => p.artworkId),
        }),
    );

  return {
    exhibition,
    // A failed refetch keeps the data, so neither says that the studio is unusable.
    loaded: mine.data !== undefined,
    failed: mine.isError,
    archiveLoaded: !archive.isPending,
    rooms,
    /** Artworks the curator may hang that don't hang here yet. */
    available: (archive.data ?? []).filter((a) => !placedIds.has(a.id)),
    busy,
    /** Null until the first report resolves. */
    lint: lint.data ?? null,
    lintLoading: lint.isFetching,

    update: async (
      patch: Omit<Parameters<typeof updateMut.mutateAsync>[0], "exhibitionId">,
      message?: string,
    ) => {
      await updateMut.mutateAsync({ exhibitionId, ...patch });
      await refresh();
      if (message) toast.success(message);
    },
    deleteExhibition: async () => {
      await deleteMut.mutateAsync({ exhibitionId });
      await refresh();
      toast.success("Exhibition deleted");
    },

    addRoom: async (name: string) => {
      const created = await createRoomMut.mutateAsync({ exhibitionId, name });
      await refresh();
      toast.success("Room added");
      return created;
    },
    updateRoom: async (roomId: string, details: { name: string; description: string | null }) => {
      await updateRoomMut.mutateAsync({ roomId, ...details });
      await refresh();
      toast.success("Room saved");
    },
    deleteRoom: async (roomId: string) => {
      await deleteRoomMut.mutateAsync({ roomId });
      await refresh();
      toast.success("Room deleted");
    },
    /** Put a room in the slot of another. */
    moveRoom: async (roomId: string, targetId: string) => {
      const roomIds = reorder(
        rooms.map((r) => r.id),
        roomId,
        targetId,
      );
      await reorderRoomsMut.mutateAsync({ exhibitionId, roomIds });
      await refresh();
    },

    addToRoom: (roomId: string, artworkIds: string[]) =>
      rehang(roomId, (ids) => [...new Set([...ids, ...artworkIds])]),
    removeFromRoom: (roomId: string, artworkId: string) =>
      rehang(roomId, (ids) => ids.filter((id) => id !== artworkId)),
    moveInRoom: (roomId: string, sourceId: string, targetId: string) =>
      rehang(roomId, (ids) => reorder(ids, sourceId, targetId)),
    setPlacement: (roomId: string, artworkId: string, patch: PlacementPatch) =>
      void editHang(
        roomId,
        (placements) => placements.map((p) => (p.artworkId === artworkId ? { ...p, ...patch } : p)),
        () => setRoomPlacementsMut.mutateAsync({ roomId, placements: [{ artworkId, ...patch }] }),
      ),
  };
}
