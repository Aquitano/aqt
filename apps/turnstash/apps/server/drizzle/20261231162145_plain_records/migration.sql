-- src/db/unpack.ts has emptied record_segments before this runs. If a record were still packed, SET NOT NULL at the
-- end would fail and Postgres would bring the dropped table back.
ALTER TABLE "source_records" DROP CONSTRAINT "source_records_segment_ref_record_segments_id_fkey";--> statement-breakpoint
DROP TABLE "record_segments";--> statement-breakpoint
ALTER TABLE "source_records" DROP CONSTRAINT "source_records_payload_or_segment";--> statement-breakpoint
DROP INDEX "source_records_unsealed";--> statement-breakpoint
DROP INDEX "source_records_segment";--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "cleaned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_records" DROP COLUMN "segment_ref";--> statement-breakpoint
ALTER TABLE "source_records" ALTER COLUMN "payload" SET NOT NULL;--> statement-breakpoint
-- A text or thinking part that repeated the search text only named where it starts, in characters. It holds its text again.
UPDATE messages SET parts = (
	SELECT jsonb_agg(CASE
		WHEN part->>'type' IN ('text', 'thinking') AND NOT part ? 'text' THEN (part - 'at' - 'length') || jsonb_build_object('text',
			CASE WHEN part ? 'at' THEN substr(messages.text, (part->>'at')::int + 1, (part->>'length')::int) ELSE messages.text END)
		ELSE part END ORDER BY position)
	FROM jsonb_array_elements(parts) WITH ORDINALITY AS stored(part, position))
WHERE jsonb_path_exists(parts, '$[*] ? ((@.type == "text" || @.type == "thinking") && !exists(@.text))');
