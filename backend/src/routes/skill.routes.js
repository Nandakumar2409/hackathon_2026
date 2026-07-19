import { Router } from "express";
import { listSkills, getSkill } from "../controllers/skill.controller.js";

export const skillRouter = Router();
skillRouter.get("/",             listSkills);
skillRouter.get("/:skillName",   getSkill);
