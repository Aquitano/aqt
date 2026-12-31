-- Files leave Postgres for FILES_DIR. The server moves them after it has started and empties blobs_to_move, which a
-- later version drops. Renaming the table keeps this quick, however many files it holds.
ALTER TABLE "blobs" RENAME TO "blobs_to_move";--> statement-breakpoint
ALTER TABLE "blobs_to_move" RENAME CONSTRAINT "blobs_pkey" TO "blobs_to_move_pkey";--> statement-breakpoint
CREATE TABLE "blobs" (
	"sha256" text PRIMARY KEY,
	"media_type" text,
	"bytes" integer
);
--> statement-breakpoint
INSERT INTO "blobs" ("sha256") SELECT "sha256" FROM "blobs_to_move";--> statement-breakpoint
ALTER TABLE "record_blobs" DROP CONSTRAINT "record_blobs_sha256_blobs_sha256_fkey";--> statement-breakpoint
ALTER TABLE "record_blobs" ADD CONSTRAINT "record_blobs_sha256_blobs_sha256_fkey" FOREIGN KEY ("sha256") REFERENCES "blobs"("sha256");
