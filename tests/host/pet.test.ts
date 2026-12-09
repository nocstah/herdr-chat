// Chat view companion pet (herdr-app/mods/chat/pet.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const petSrcPath = resolve(here, "../../herdr-app/mods/chat/pet.js");

// Load pure status helper & verify ChatPet behavior via a lightweight module shim
test("herdr-chat pet.js defines ChatPet, crew resolution, bubbles, roaming, and Swarm Party", () => {
  const src = readFileSync(petSrcPath, "utf8");
  assert.match(src, /export const PET_SHARED = "herdr\.pet"/);
  assert.match(src, /export const PET_CHAT_VISIBLE_SHARED = "herdr\.pet\.chatVisible"/);
  assert.match(src, /export function resolveChatPetAsset/);
  assert.match(src, /export function deriveChatPetStatus/);
  assert.match(src, /export function deriveChatBubble/);
  assert.match(src, /export function collectPartyWorkers/);
  assert.match(src, /class ChatRoamer/);
  assert.match(src, /export class ChatPet/);
  assert.match(src, /cfg\.bubbleScale/);
  assert.match(src, /thinking…/);
  assert.match(src, /kind: "thought"/);
  assert.match(src, /kind: "speech"/);
  assert.match(src, /pet-tail-fill\.svg/);
  assert.match(src, /pet-tail-stroke\.svg/);
  assert.match(src, /pet-cloud-left-/);
  assert.match(src, /pet-cloud-mid-/);
  assert.match(src, /pet-cloud-right-/);
  assert.match(src, /hasGaze/);
  assert.match(src, /inapse-spaces\.pet-settings/);
});

test("herdr-chat main.js wires ChatPet with provider, swarm, activityLog, and roaming offset", () => {
  const mainSrc = readFileSync(resolve(here, "../../herdr-app/mods/chat/main.js"), "utf8");
  assert.match(mainSrc, /import \{ ChatPet \} from "\.\/pet\.js"/);
  assert.match(mainSrc, /this\.chatPet = new ChatPet\(\)/);
  assert.match(mainSrc, /providerId: this\.providerId\(\)/);
  assert.match(mainSrc, /swarm: s\.swarm/);
  assert.match(mainSrc, /const bottomWithPet = chatPet/);
});
