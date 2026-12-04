-- Card notices can carry one audio, video, or GIF file.
ALTER TABLE "TeamNotice" ADD COLUMN "mediaUrl" TEXT;
ALTER TABLE "TeamNotice" ADD COLUMN "mediaKind" TEXT;
