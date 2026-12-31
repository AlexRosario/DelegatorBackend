-- Roll-call numbers restart each session, so a bill can have House roll #12 in both years of a Congress.
-- Session from the vote's date: the Congress's first calendar year is session 1, later dates session 2.
ALTER TABLE "RollCall" ADD COLUMN "session" INTEGER;
UPDATE "RollCall"
SET "session" = CASE
	WHEN extract(year from "date")::int - (1789 + 2 * (split_part("billId", '-', 1)::int - 1)) >= 1 THEN 2
	ELSE 1
END;
ALTER TABLE "RollCall" ALTER COLUMN "session" SET NOT NULL;

-- The unique now includes the session.
DROP INDEX "RollCall_billId_chamber_rollNumber_key";
CREATE UNIQUE INDEX "RollCall_billId_chamber_session_rollNumber_key" ON "RollCall"("billId", "chamber", "session", "rollNumber");
