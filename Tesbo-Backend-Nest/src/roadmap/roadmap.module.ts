import { Module } from "@nestjs/common";
import { LegacyModule } from "../legacy/legacy.module";
import { RoadmapController } from "./roadmap.controller";

@Module({
  imports: [LegacyModule],
  controllers: [RoadmapController]
})
export class RoadmapModule {}
