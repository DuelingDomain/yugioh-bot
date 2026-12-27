// Cards that do not work in multiplayer tables, under ADR-0002 (docs/adr/0002-multiplayer-duel-rules.md).
// Scenario catalog and script evidence: docs/specs/2026-09-30-multiplayer-card-scenarios.md
// Script evidence (cNNN.lua:line) for each entry: tests/scenarios/multiplayer/catalog.ts
// The test tests/scenarios/multiplayer/catalog.test.ts checks every code and every cited line
// against data/duel-engine-next.
// Alternate-art passcodes are NOT listed here. The deck check matches them through the
// `alias` column of cards.cdb (an alternate art has alias = original passcode).

/** Table kinds for deck validation. "1v1" is the classic duel and has no multiplayer list. */
export type MultiplayerTable = "1v1" | "tag" | "ffa3" | "ffa4";

export type MultiplayerFormat = "ffa3" | "ffa4" | "tag";

export type MultiplayerCategory =
  | "symmetry" // the script treats "me" and "the opponent" as two equal sides
  | "hand-swap" // the script reads or replaces both hands with one chooser per side
  | "control-swap" // the script swaps control between two named players
  | "turn-count" // a counter or a reset that counts "the opponent's turns"
  | "turn-order" // the script skips or adds a turn for one player
  | "alt-win" // the script ends the duel with Duel.Win; allowed when the owner wins (owner 2026-10-18, 2026-11-22), forbidden when the owner loses or both players are compared
  | "global-state" // a per-player global flag table with two slots
  | "chooser" // the script asks "the opponent" to choose and assumes only one
  | "lp-reset"; // the script sets or compares the LP of exactly two players

export interface MultiplayerForbidden {
  code: number;
  name: string;
  category: MultiplayerCategory;
  reason: string;
  formats: MultiplayerFormat[];
  /** Explicit owner decision; suppresses scanner Tag gaps without hiding script changes. */
  tagDecision?: { allowed: true; source: string };
}

const FFA: MultiplayerFormat[] = ["ffa3", "ffa4"];
const ALL: MultiplayerFormat[] = ["ffa3", "ffa4", "tag"];

export const MULTIPLAYER_FORBIDDEN: readonly MultiplayerForbidden[] = [
  // --- 2026-11-16 data review: docs/audits/2026-11-16-engine-data-review.md
  { code: 54475145, name: "Heart of the Blue-Eyes", category: "global-state", reason: "Its Ankh flag and summon-event group need a live multiplayer proof that the flag belongs to the correct seat or team and only the chosen opponent's summoned monsters are sent to the GY.", formats: ALL },
  { code: 100461101, name: "Arcana Force VIII - The Strength", category: "control-swap", reason: "Its coin effect saves a folded opponent before the result. Both control branches need an explicit chosen opponent, including one opposing member in Tag, and a live multiplayer proof.", formats: ALL },
  // --- 2026-11-09 data review: docs/audits/2026-11-09-engine-data-review.md
  // Stock scripts need multiplayer adaptation before admission.
  { code: 101403005, name: "Amazoness Chain Master - Brink of Death Chain Dance", category: "chooser", reason: "Its GY trigger does not declare one opponent. The Level 10 choice, summon and random hand discard must all use that same chosen opponent, including one opposing member in Tag.", formats: ALL },
  { code: 101403067, name: "Power of the Duelist", category: "global-state", reason: "Its global Attribute tracker writes flags using a folded reason player. It needs real-seat tracking in FFA and verified team tracking in Tag before the End Phase penalty can read the correct player's activations.", formats: ALL },
  // --- PR #395: temporary pre-release restrictions; review: docs/audits/2026-10-19-engine-data-395.md
  { code: 100459021, name: "Flashforce Sword", category: "chooser", reason: "Its delayed hand return saves a folded controller; in Tag a card banished from the second opponent can return to the wrong team member.", formats: ALL },
  { code: 101403004, name: "The Sun God's Torture Device - Viser Des Shock", category: "chooser", reason: "Its GY trigger can bind the reason player instead of the player whose GY received the monster, so the damage can reach an unrelated opponent.", formats: ALL },
  { code: 46983930, name: "Stars of Raise Moon", category: "global-state", reason: "Its two-player name cache and draw operation need all-player handling, including the Tag partner.", formats: ALL },
  { code: 65195679, name: "Trirealm Rift Verdict", category: "global-state", reason: "Its two-slot Attribute cache and combined summon-event group need a multiplayer scenario before use.", formats: ALL },
  { code: 100459025, name: "Final Journey of the Soul", category: "symmetry", reason: "Its response does not check that the activating player is an opponent; revival and removal must stay with the causal opponent.", formats: ALL },
  { code: 100460030, name: "Marincess Truth Heart", category: "global-state", reason: "Its two-slot Link Rating cache needs seat keys in FFA and a verified team reset in Tag.", formats: ALL },
  { code: 100463005, name: "Time Chain", category: "turn-count", reason: "It saves folded controllers for delayed returns and counts two-player Standby Phases; real controller seats must be kept.", formats: ALL },
  { code: 101403023, name: "The Secret Crane Princess Who Returns A Favor", category: "symmetry", reason: "Its draw operation reaches only two players; all living players must draw before one chosen opponent can draw again.", formats: ALL },
  { code: 101403040, name: "Lethargisaurus", category: "symmetry", reason: "Its recovery groups all opponents into one LP payment; its response limit also needs a real player check.", formats: ALL },
  { code: 101403052, name: "The Sun God Leading Down into Darkness", category: "symmetry", reason: "It combines the destroyed monsters of different opponents into one damage payment instead of damaging each real controller.", formats: FFA },
  { code: 101403061, name: "Ars Magna Academic Arcane Apparition Acropolis", category: "global-state", reason: "Its two-slot declaration cache is replaced at turn end; seat keys and repeated summon choices need a multiplayer scenario.", formats: ALL },
  // --- hand-swap: both hands, one chooser per side
  // --- alt-win
  { code: 95308449, name: "Final Countdown", category: "alt-win", reason: "It keeps one counter for each of two players and then ends the duel.", formats: ALL },
  { code: 28566710, name: "Last Turn", category: "alt-win", reason: "It compares two players and ends the duel with win, loss or draw.", formats: ALL },
  { code: 37984331, name: "True Exodia", category: "alt-win", reason: "It ends the duel with a win for 'the opponent of the controller', so its controller loses. The owner decision of 2026-11-22 covers wins for the owner only. FFA and Tag have no single opponent, and it is not decided whether only the controller (or team) loses and the duel goes on.", formats: ALL },
  { code: 42776960, name: "Relay Soul", category: "alt-win", reason: "It ends the duel with a win for the opponent saved when it was summoned, so its controller loses. The owner decision of 2026-11-22 covers wins for the owner only. FFA and Tag have no single saved opponent, and it is not decided whether only the controller (or team) loses and the duel goes on.", formats: ALL },
];

/**
 * Cards legal in at least one format that need a per-card multiplayer rule (ADR-0002).
 * The deck check does NOT use this list. `rule` is the decided rule. `engine` is "native" when the engine (core patch or
 * overlay script) does the rule AND a live scenario of tests/scenarios/multiplayer proves it for this card, and "pending"
 * when no live scenario proves it for this card yet (the shared script code may still work). `proven` names the table formats
 * that a live scenario proves, in the order ffa3, ffa4, tag (empty when pending). Both come from CARD_RULE_PROOF below.
 * catalog.test.ts compares CARD_RULE_PROOF with LIVE_PROOF in catalog.ts, which names the scenarios.
 * A card may stay forbidden in another format. Its proven formats must not overlap that ban.
 */
export interface MultiplayerCardRule {
  code: number;
  name: string;
  /** The decided rule, in one or two short sentences. */
  rule: string;
  engine: "pending" | "native";
  proven: MultiplayerFormat[];
}

/** An entry of the rule list before `engine` and `proven` are set from CARD_RULE_PROOF. */
type MultiplayerCardRuleDraft = Omit<MultiplayerCardRule, "engine" | "proven">;

const TRIBUTE_TO_FIELD =
  "The card goes to the field of the player whose monster was Tributed. In Tag, that player is an opposing member.";
const KAIJU_RULE = `${TRIBUTE_TO_FIELD} The summon with no Tribute needs a Kaiju on the field of any opponent and goes to your own field. If the opponent picked for the Tribute is eliminated before the summon is done, the card is not summoned and stays in your hand.`;
const RA_RULE = "All Tributed monsters come from ONE opponent, and the card goes to the field of that opponent. In Tag, that opponent is an opposing member.";

const MYSTIC_MINE_RULE =
  "Only an opponent that alone controls more monsters than you is locked (no monster effect, no attack). The sum of two opponents does not count. You are locked if at least one opponent controls fewer monsters than you. It destroys itself in the End Phase only when every living player controls the same number of monsters. In Tag, compare the joined monster counts of the two teams.";
const NUMERON_DRAGON_RULE =
  "It is offered only when a direct attack goes at YOU (in Tag, at your team). A direct attack at another seat does not offer it. Each duelist Sets from its own Graveyard.";
const ULTIMATE_SKY_RULE =
  "In free-for-all, you pick one opponent when you activate it. The card is offered when ONE opponent controls more monsters than you, and it reads only that opponent.";
const DICE_JAR_RULE =
  "You and one opponent, picked when it flips, each roll a die. Only the side that loses the roll takes the damage, and nobody else changes. In Tag, the team LP takes it.";

const PICK_ONE_COUNT =
  "In free-for-all, you pick one opponent when you activate it. The card compares you with that opponent only.";
const JOINED_COUNT = "In Tag, the fields of the two opposing members are joined, and the opposing team chooses from its joined field.";
const OPPONENT_FIELD_SUMMON =
  "The summoning player picks one opponent when they summon. The card or the tokens go to the field of that opponent. In Tag, that opponent is an opposing member.";

/**
 * Cards with an effect that Special Summons a card or tokens to the field of an opponent
 * (`Duel.SpecialSummon(..., tp, 1-tp, ...)` in the card script). Found by a scan of the card scripts.
 * Each one gets OPPONENT_FIELD_SUMMON. The scenario test checks that the scan finds no card that is missing here.
 */
const OPPONENT_FIELD_EFFECT_SUMMON: readonly (readonly [number, string])[] = [
  [131182, "Miracle Flipper"],
  [561300, "Poisonous Viper"],
  [1041278, "Branded Expulsion"],
  [3376703, "Arcana Force V - The Hierophant"],
  [3685372, "CXyz Gimmick Puppet Fanatix Machinix"],
  [6203182, "Two Toads with One Sting"],
  [7392745, "Chewbone"],
  [7623640, "Ceruli, Guru of Dark World"],
  [8837932, "Cubic Mandala"],
  [9400127, "Flogos, the Ogdoadic Boundless"],
  [10158145, "Knightmare Corruptor Iblee"],
  [11654067, "Fire Ejection"],
  [11677278, "Mimighoul Armor"],
  [13204145, "Mimighoul Maker"],
  [13452889, "Vector Scare Archfiend"],
  [13935001, "Lunalight Serenade Dance"],
  [14283055, "Concours de Cuisine (Culinary Confrontation)"],
  [14470845, "Ojama Duo"],
  [17000165, "Reptilianne Recoil"],
  [17228908, "Lost World"],
  [22404675, "Mithra the Thunder Vassal"],
  [22411609, "Volcanic Trooper"],
  [23920796, "Mimighoul Cerberus"],
  [25131968, "Ken the Warrior Dragon"],
  [26259179, "Couple of Aces"],
  [26364381, "Demiurge Ema"],
  [26913989, "Geistgrinder Golem"],
  [26964762, "Destiny HERO - Dark Angel"],
  [28062325, "Bamboo Scrap"],
  [29843091, "Ojama Trio"],
  [30069398, "Wall of Ivy"],
  [31313405, "Salamangreat Pyro Phoenix"],
  [31322640, "Allure Palace"],
  [33970665, "Guts of Steel"],
  [34968834, "Lucent, Netherlord of Dark World"],
  [36890111, "Mansion of the Dreadful Dolls"],
  [37129797, "Vampire Sucker"],
  [38041940, "Seed of Flame"],
  [38811586, "Albion the Sanctifire Dragon"],
  [39829561, "Destiny HERO - Departed"],
  [40343749, "House Duston"],
  [41141943, "Superheavy Samurai Transporter"],
  [42956963, "Nightmare Archfiends"],
  [43066927, "Mimighoul Fairy"],
  [44265115, "Brain Controller"],
  [44689688, "Jurrac Spinos"],
  [46647144, "World Legacy - \"World Lance\""],
  [47126872, "Space-Time Police"],
  [48228390, "Pyrite Knight"],
  [49966595, "Graydle Parasite"],
  [50415441, "Mimighoul Archfiend"],
  [52126602, "Gen the Diamond Tiger"],
  [52782439, "Exceptional Schedule"],
  [54191698, "Number 29: Mannequin Cat"],
  [54658815, "Remote Rebirth"],
  [55465441, "Give and Take"],
  [56562619, "Black Dragon Ninja"],
  [57357130, "Salamangreat Weasel"],
  [57844634, "Nimble Musasabi"],
  [59900655, "Gold Pride - Nytro Head"],
  [61665245, "Summon Sorceress"],
  [62767644, "Inferno of the Ashened"],
  [63013339, "Sky Striker Ace - Camellia"],
  [63086455, "Terrors of the Overroot"],
  [65477143, "Abyss Actor - Liberty Dramatist"],
  [65676461, "Number 32: Shark Drake"],
  [66094973, "Transforming Sphere"],
  [66661678, "Royal Knight of the Ice Barrier"],
  [67508932, "Timelord Progenitor Vorpgate"],
  [68378605, "Vodnika the Fountain Spirit"],
  [69811710, "Girsu, the Orcust Mekk-Knight"],
  [71015787, "Silent Wobby"],
  [71645242, "Black Garden"],
  [72554664, "Light of the Branded"],
  [73355951, "Alpha Summon"],
  [74440055, "Cactus Fighter"],
  [75524092, "Vicious Claw"],
  [76384284, "Trojan Gladiator Beast"],
  [76683171, "Worm Ugly"],
  [78610936, "Xyz Encore"],
  [78783557, "Veidos the Eruption Dragon of Extinction"],
  [80044027, "Mikanko Fire Dance"],
  [80551022, "Mimighoul Slime"],
  [80978111, "Flying \"C\""],
  [81003500, "Elemental HERO Necroid Shaman"],
  [81522098, "Mimighoul Dragon"],
  [81794107, "R.B. Lambda Cannon"],
  [82012319, "Scrap Golem"],
  [82773292, "Indulged Darklord"],
  [82933935, "Mimighoul Flower"],
  [82994509, "Horseytail"],
  [83778600, "Foolish Revival"],
  [85698115, "Terrors of the Afterroot"],
  [87170768, "Contact \"C\""],
  [88124568, "SPYRAL Double Agent"],
  [90884403, "Phantasmal Lord Ultimitl Bishbaalkin"],
  [93775296, "Reverse Reuse"],
  [93912845, "Revival Gift"],
  [93983867, "Trick Box"],
  [96857854, "Diamond Duston"],
  [99229085, "Gimmick Puppet Cattle Scream"],
  [99330325, "Interrupted Kaiju Slumber"],
];

const CARD_RULE_DRAFTS: readonly MultiplayerCardRuleDraft[] = [
  // --- PR #395 reviewed scanner findings. Proof remains pending unless CARD_RULE_PROOF names live scenarios.
  { code: 73443672, name: "Underworld Circle", rule: "Every living duelist needs five monsters in their GY. Destroy all fields, banish monsters from every Deck, and let each living duelist summon in turn order. The existing overlay includes the Tag partner." },
  { code: 39513225, name: "Seventh Barian's", rule: "Count Xyz Monsters on all fields and damage every living duelist. Extra Deck summon flags use one slot per FFA seat or Tag team. Keep the existing all-player overlay." },
  { code: 99505609, name: "Bingo Card", rule: "Columns use only the fixed facing pair. After destruction, every living duelist draws one card, including the Tag partner. Keep the existing column and draw overlay." },
  { code: 100200294, name: "Power Connection", rule: "The global activation tracker records the real event player. Its flag is per seat in FFA and per team in Tag; its other effects use only your cards." },
  { code: 8540055, name: "Trirealm Rift Blizzards", rule: "In FFA, one opponent alone must control more monsters than you. In Tag, compare the joined fields of each team. The existing core condition scan already checks one opponent at a time." },
  { code: 100459011, name: "Penalty Game \"GREED, the Illusion of Avarice\"", rule: "Choose one qualifying opponent in FFA. Read that opponent's hand and total cards, deal damage only to that opponent, and banish only their hand. The global flag records the real reason player." },
  { code: 100459023, name: "Gearfried the Steel Knight", rule: "The global destruction tracker records the real previous controller. Its flag is per seat in FFA and per team in Tag. The summon and equip operations use your hand and your team's field or GY." },
  { code: 100459024, name: "Spell Card \"Enemy Controller\"", rule: "Choose one opponent in FFA and target only their monster. Use that target for the extra Tribute permission; other opponents and the Tag partner do not supply that opponent target. The destroy branch still works if the target changes control; a target that leaves play causes no error." },
  { code: 75934716, name: "Cielo, the Veil of Raise Moon", rule: "The global non-draw tracker records the real reason player. Flags are per seat in FFA and per team in Tag. Hand and Extra Deck restrictions apply to the activating player. Any activated opponent target uses one chosen opponent; a continuous opponent condition covers all qualifying opponents." },
  { code: 11333460, name: "Carol, the Elegance of Raise Moon", rule: "The global non-draw tracker records the real reason player. Flags are per seat in FFA and per team in Tag. Hand and Extra Deck restrictions apply to the activating player. Any activated opponent target uses one chosen opponent; a continuous opponent condition covers all qualifying opponents." },
  { code: 47828069, name: "Lapi, the Wings of Raise Moon", rule: "The global non-draw tracker records the real reason player. Flags are per seat in FFA and per team in Tag. Hand and Extra Deck restrictions apply to the activating player. Any activated opponent target uses one chosen opponent; a continuous opponent condition covers all qualifying opponents." },
  { code: 74212164, name: "Sharna, the Blade of Raise Moon", rule: "The global non-draw tracker records the real reason player. Flags are per seat in FFA and per team in Tag. Hand and Extra Deck restrictions apply to the activating player. Any activated opponent target uses one chosen opponent; a continuous opponent condition covers all qualifying opponents." },
  { code: 10611873, name: "Kulshe, the Beacon of Raise Moon", rule: "The global non-draw tracker records the real reason player. Flags are per seat in FFA and per team in Tag. Hand and Extra Deck restrictions apply to the activating player. Any activated opponent target uses one chosen opponent; a continuous opponent condition covers all qualifying opponents." },
  { code: 47605577, name: "Squeeze, the New Moon of Raise Moon", rule: "The global non-draw tracker records the real reason player. Flags are per seat in FFA and per team in Tag. Hand and Extra Deck restrictions apply to the activating player. Any activated opponent target uses one chosen opponent; a continuous opponent condition covers all qualifying opponents." },
  { code: 9362643, name: "The Bright Lights of Raise Moon", rule: "The global non-draw tracker records the real reason player. Flags are per seat in FFA and per team in Tag. Hand and Extra Deck restrictions apply to the activating player. Any activated opponent target uses one chosen opponent; a continuous opponent condition covers all qualifying opponents." },
  { code: 101403001, name: "The Sun God's Poet - Helpoemer", rule: "The global Sun God GY tracker records the real controller. Flags are per seat in FFA and per team in Tag. In FFA, the optional discard requires every living opponent to have at least 2000 more LP, even with an opponent already selected. Activated opponent resources use one declared opponent; an either-GY target remains a card choice from any living GY." },
  { code: 101403002, name: "The Sun God's Destructor - Makyura", rule: "The global Sun God GY tracker records the real controller. Flags are per seat in FFA and per team in Tag. Activated opponent resources use one declared opponent; an either-GY target remains a card choice from any living GY." },
  { code: 101403003, name: "The Sun God's Terror Machine - Gil Garth", rule: "The global Sun God GY tracker records the real controller. Flags are per seat in FFA and per team in Tag. Activated opponent resources use one declared opponent; an either-GY target remains a card choice from any living GY." },
  // --- whole-table hand and Exodia rules (owner 2026-10-18)
  { code: 72892473, name: "Card Destruction", rule: "In FFA3, FFA4 and Tag, every living player discards their whole hand, then draws the same number of cards. Draw in turn order from the turn player. Owner 2026-10-18." },
  { code: 74519184, name: "Hand Destruction", rule: "In FFA3, FFA4 and Tag, every living player chooses 2 cards from their own hand in turn order from the turn player. Send those cards to the GY, then each player draws 2. Owner 2026-10-18." },
  { code: 33396948, name: "Exodia the Forbidden One", rule: "Five pieces in one player's hand win the whole duel. All other players lose at the same time, with no places. In Tag, that player's team wins and the other team loses. Count one claim per team in Tag: simultaneous complete hands on the same team win for that team and the other team loses; only simultaneous claims from both teams draw. In FFA, two or more players completing Exodia at the same time give everyone a draw. Reveal complete hands to every living player. Other 'you win' cards stay forbidden. Owner 2026-10-18." },
  // --- 'you win' cards: the owner wins, every other player loses (owner 2026-11-22; same result as Exodia the Forbidden One)
  { code: 13893596, name: "Exodius the Ultimate Forbidden Lord", rule: "Its win fires after 5 different Forbidden One monsters sent by its own effect are in the owner's GY. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 10000040, name: "Holactie the Creator of Light", rule: "The player who Special Summons it is the owner of the win. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 15862758, name: "Number iC1000: Numerounius Numerounia", rule: "It wins for its controller when it has not battled in an opponent turn. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 5008836, name: "Exodia, the Legendary Defender", rule: "It wins for its controller when it destroys a DARK Fiend of any opponent by battle. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 53334641, name: "Ghostrick Angel of Mischief", rule: "It wins for its controller when it has 10 Xyz Materials. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 6165656, name: "Number C88: Gimmick Puppet Disaster Leo", rule: "It wins for its controller at the End Phase of their turn when its opponent has 2000 LP or less. In FFA every living opponent must have 2000 LP or less (owner 2026-11-22; its 1000 burn still uses the choose-one-opponent rule). In Tag the opposing team LP is compared. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 66765023, name: "Flying Elephant", rule: "It wins for its controller when it deals battle damage to any opponent with a direct attack. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 69553552, name: "F.A. Winners", rule: "It wins for its controller when 3 of their banished cards have different names. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 77751766, name: "Summer Schoolwork Successful!", rule: "It wins for its controller when their Deck has 1 card or less after its effect. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 8062132, name: "Vennominaga the Deity of Poisonous Snakes", rule: "It wins for its controller when it has 3 counters. Each counter comes from battle damage dealt to any opponent. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 81171949, name: "Jackpot 7", rule: "It wins for its controller when 3 copies are banished. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 94212438, name: "Destiny Board", rule: "It wins for its controller when 4 Spirit Message cards are on their field. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 96637156, name: "Musical Sumo Dice Games", rule: "It wins for its controller when it gets its 7th Xyz Material. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 97795930, name: "Phantasm Spiral Assault", rule: "It wins for its controller when its counter reaches 3. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 48995978, name: "Number 88: Gimmick Puppet of Leo", rule: "It wins for its controller when it has 3 counters. When its condition is met in FFA, its owner wins and every other player loses at the same time, with no places. In Tag, the owner's team wins and the other team loses. Owner 2026-11-22." },
  { code: 35059553, name: "Kaiser Colosseum", rule: "In FFA, compare the monster count of the actual summoning opponent with your field. Other opponents' monsters do not count. Tag keeps the joined team fields, including partner monsters used for a Tribute Summon. (owner 2026-10-18)" },
  { code: 21208154, name: "The Wicked Avatar", rule: "In FFA, choose one opponent. Only that opponent cannot activate Spells and Traps for two of their turns. In Tag, lock the opposing team for two opposing turns. The source must be Normal Summoned as its card text requires. (owner 2026-10-18)" },
  { code: 23846921, name: "Arcana Force XXI - The World", rule: "Heads skips only the chosen opponent's next turn in FFA and Tag. Other duelists keep their turns. Tails chooses one opponent's top GY card during an opposing Draw Phase, including a non-turn opponent. Count and index the same chosen GY. (owner 2026-10-18)" },
  { code: 23746827, name: "Million-Century Ice Prison", rule: "Bind the real opponent whose monster effect met the condition. End that player's current phase or skip their next Main Phase 1, as chosen. In Tag, the other opposing member keeps Main Phase 1. (owner 2026-10-18)" },
  { code: 100200298, name: 'Counter Spell "Negate Attack"', rule: "When responding to an attack, compare only the attacking opponent's monsters in FFA, negate that attack, and end that player's Battle Phase. Tag compares the joined opposing field. The monster-effect branch negates and destroys the opponent's actual effect source. Its GY summon follows only your own normal draw, including in Tag. Do not choose an unrelated opponent. (owner 2026-10-18)" },
  { code: 17178486, name: "Life Equalizer", rule: "Compare you with one chosen opponent in FFA. If the LP difference is at least 8000, set both LP to 3000. Tag compares and changes the two team LP totals. (owner 2026-10-18)" },
  { code: 15305240, name: "Creature Seizure", rule: "Choose one opponent in FFA. You choose your Normal Monster and that opponent chooses their monster, then swap those two monsters. Tag keeps joined fields and one opposing chooser; the real controller seats swap the chosen cards. (owner 2026-10-18)" },
  { code: 13532663, name: "Dummy Golem", rule: "Choose one opponent in FFA. That opponent chooses their monster to swap with Dummy Golem. Tag uses one opposing chooser and the joined opposing field; the real controller seats swap the chosen cards. (owner 2026-10-18)" },
  { code: 30426226, name: "Switcheroroo", rule: "In FFA, compare your monster count with one chosen opponent and swap those two fields only. In Tag, compare the two joined fields and swap all monsters at once. Each monster moves to its facing opposing seat: p0/p1 or p2/p3. Check every receiving field before any move. (owner 2026-10-18)" },
  { code: 33508719, name: "Morphing Jar", rule: "Every living duelist discards their hand, then draws 5 cards in turn order from the turn player. Include each Tag member. (owner 2026-10-18)" },
  { code: 14057297, name: "Multiple Destruction", rule: "Each living duelist must have at least 3 cards in hand. Return all hands to the bottom of their owners' Decks and sort those cards in turn order. You lose 300 LP per returned card. If you still have LP, every living duelist draws 5 in turn order. Include each Tag member. (owner 2026-10-18)" },
  { code: 17484499, name: "Exchange of the Spirit", rule: "In FFA, every living duelist must have at least 15 cards in their GY. Tag checks each joined team GY. After you pay 1000 LP, each real duelist swaps their own Deck and GY, in turn order from the turn player. (owner 2026-10-18)" },
  { code: 98139712, name: "Skull Invitation", rule: "Every card sent to the GY deals 300 damage to its real owner. Count all living owners separately. In Tag, each owner's team LP takes the damage. (owner 2026-10-18)" },
  { code: 62966332, name: "Convulsion of Nature", rule: "Reverse every living duelist's Deck while this card applies. Restore all those Decks when the effect ends. Include each Tag member. (owner 2026-10-18)" },
  { code: 37313786, name: "Gamble", rule: "One opponent must have at least 6 cards in hand; do not add FFA hands together. You must have at most 2 cards in hand. The coin result affects only you: draw until you have 5 cards, or skip your own next turn. Tag keeps its joined-count condition. (owner 2026-10-18)" },
  { code: 22804644, name: "Doom Virus Dragon", rule: "In FFA, choose one opponent. Check and destroy only that opponent's eligible hand and field monsters, then their eligible draws for 3 of their turns. Other opponents keep their cards. Tag keeps its opposing-side fields and current turn-count rule. (owner 2026-10-18)" },
  { code: 18326736, name: "Tellarknight Ptolemaeus", rule: "Choose one opponent in FFA or one opposing member in Tag. Skip only that duelist's next turn. Other duelists keep their turns, and the chosen duelist returns on the next cycle. (owner 2026-10-18)" },
  { code: 6357341, name: "The Six Shinobi", rule: "Choose one opponent in FFA or one opposing member in Tag. Skip only that duelist's next turn. Other duelists keep their turns, and the chosen duelist returns on the next cycle. (owner 2026-10-18)" },
  { code: 22888900, name: "Grisaille Prison", rule: "The restriction applies to every field. In FFA, choose one opponent whose next turn sets the end of the restriction. Keep that duration through other seats' turns. Tag keeps its current turn-count rule. (owner 2026-10-18)" },
  { code: 92182447, name: "Mischief of the Time Goddess", rule: "Activate only at the end of your own Battle Phase, not your Tag partner's Battle Phase. Skip every intervening duelist turn, including your Tag partner, and reach your next Battle Phase. No intervening duelist draws. Your monsters can attack again in that Battle Phase. After that turn, normal turn order returns. (owner 2026-10-18)" },
  { code: 53334471, name: "Gozen Match", rule: "Check the actual receiving field for a Special Summon. In FFA, other opponents' monsters do not restrict an empty receiving field, including Angelechy Opposition and Kaiju summons. A receiving field with another Attribute still refuses the summon. Tag keeps joined team fields." },
  { code: 90846359, name: "Rivalry of Warlords", rule: "Check the actual receiving field for a Special Summon. In FFA, other opponents' monsters do not restrict an empty receiving field, including Angelechy Opposition and Kaiju summons. Tag keeps joined team fields." },
  // Owner 2026-10-18: one opponent, or the card-specific rule below.
  { code: 101402094, name: "Angelechy Opposition", rule: "You choose one eligible opponent. Check the zones on that player's field and summon to that field. In Tag, choose one opposing member. (owner 2026-10-18)" },
  { code: 82301904, name: "Chaos Emperor Dragon - Envoy of the End", rule: "Owner decision 2026-10-18: CED uses you + one chosen opponent in FFA. Send cards from your hand and field and the chosen opponent's hand and field only. Inflict 300 damage to that opponent for each card sent to their GY. Tag keeps its all-duelist send and opposing-team damage. (owner 2026-10-18)" },
  { code: 83555666, name: "Ring of Destruction", rule: "Choose one opponent and target a face-up monster they control. Check that opponent's LP. You take damage first; that opponent then takes the damage you took. Tag uses team LP. (owner 2026-10-18)" },
  { code: 57728570, name: "Crush Card Virus", rule: "Choose one opponent. In FFA, check only their hand, monsters and Deck; that opponent makes the optional Deck choice. They take no damage until the end of the next turn. Tag keeps joined opposing fields and team LP, with one member's hand and Deck. Use the current card text, with no repeated draw checks. (owner 2026-10-18)" },
  { code: 27204311, name: "Nibiru, the Primal Being", rule: "Count each real opponent's summons in this turn, including off-turn summons. Activate when any single opponent reached 5; do not add opponents' counts. Choose a qualifying opponent. In FFA, Tribute face-up monsters from your field and that opponent's field only. In Tag, Tribute both full sides. Summon Nibiru to you and the Token to that chosen duelist. (owner 2026-10-18)" },
  // --- Kaiju and Lava summon: Tribute a monster of an opponent, the card goes to that opponent's field
  { code: 55063751, name: "Gameciel, the Sea Turtle Kaiju", rule: KAIJU_RULE },
  { code: 28674152, name: "Radian, the Multidimensional Kaiju", rule: KAIJU_RULE },
  { code: 29726552, name: "Kumongous, the Sticky String Kaiju", rule: KAIJU_RULE },
  { code: 36956512, name: "Gadarla, the Mystery Dust Kaiju", rule: KAIJU_RULE },
  { code: 48770333, name: "Thunder King, the Lightningstrike Kaiju", rule: KAIJU_RULE },
  { code: 63941210, name: "Jizukiru, the Star Destroying Kaiju", rule: KAIJU_RULE },
  { code: 93332803, name: "Dogoran, the Mad Flame Kaiju", rule: KAIJU_RULE },
  { code: 102380, name: "Lava Golem", rule: `${TRIBUTE_TO_FIELD} It must Tribute 2 monsters of the same opponent.` },
  { code: 63014935, name: "Volcanic Queen", rule: TRIBUTE_TO_FIELD },
  { code: 25920413, name: "Alien Skull", rule: TRIBUTE_TO_FIELD },
  { code: 46565218, name: "Santa Claws", rule: TRIBUTE_TO_FIELD },
  { code: 10000080, name: "The Winged Dragon of Ra - Sphere Mode", rule: RA_RULE },
  { code: 33331231, name: "Surgical Striker - H.A.M.P.", rule: "In the procedure for an opponent field, the card goes to the field of the player whose monster was Tributed. In Tag, that player is an opposing member." },
  // --- Special Summon procedure to the field of an opponent (the card, or tokens, goes to the opponent's field)
  { code: 64203620, name: "Jormungardr the Nordic Serpent", rule: OPPONENT_FIELD_SUMMON },
  { code: 91697229, name: "Fenrir the Nordic Wolf", rule: OPPONENT_FIELD_SUMMON },
  { code: 75732622, name: "Grinder Golem", rule: OPPONENT_FIELD_SUMMON },
  { code: 82090807, name: "Fallen of Argyros", rule: OPPONENT_FIELD_SUMMON },
  // --- count rules: one opponent in free-for-all, the joined opposing fields in Tag
  { code: 90669991, name: "Pineapple Blast", rule: `${PICK_ONE_COUNT} Only the monsters of that opponent are destroyed, and that opponent chooses their own monsters, as in 1v1. ${JOINED_COUNT} The count uses the monsters of both opposing members together.` },
  { code: 15693423, name: "Evenly Matched", rule: `${PICK_ONE_COUNT} Only the cards of that opponent are banished, and that opponent chooses their own cards, as in 1v1. ${JOINED_COUNT} The count uses the cards of both opposing members together.` },
  { code: 100464005, name: "Finger Game", rule: "Owner exception to the each-player rule. In free-for-all and Tag, you pick one opponent when you activate it, as in 1v1. Only you and that opponent place 2 cards, declare a number from 0 to 4 and excavate 2 cards, so the number of monsters is counted among 4 cards. The other duelists are not affected. In Tag the picked opponent is one duelist of the other team." },
  // --- effect that Special Summons a card or tokens to the field of an opponent
  ...OPPONENT_FIELD_EFFECT_SUMMON.map(([code, name]) => ({ code, name, rule: OPPONENT_FIELD_SUMMON })),
  // --- other cards that compare you with the opponents, or roll against one opponent (owner-reviewed 2026-10-01)
  { code: 76375976, name: "Mystic Mine", rule: MYSTIC_MINE_RULE },
  { code: 57314798, name: "Number 100: Numeron Dragon", rule: NUMERON_DRAGON_RULE },
  { code: 38817295, name: "Ultimate Sky", rule: ULTIMATE_SKY_RULE },
  { code: 3549275, name: "Dice Jar", rule: DICE_JAR_RULE },
  // --- the other cards use the defaults
  { code: 44656491, name: "Messenger of Peace", rule: "You pay the 100 LP only in your own Standby Phase. In Tag, only the Standby Phase of your own duelist turn counts, and the team LP pays." },
  { code: 72405967, name: "Royal Tribute", rule: "Every opponent discards the monsters in their hand. As in 1v1, you discard yours too. In Tag, 'both players' means every duelist, the partner included (R-COMMON-EACH-PLAYER)." },
  { code: 68005187, name: "Soul Exchange", rule: "You may target 1 monster of any opponent. This turn, a Tribute may use it as if you controlled it." },
  { code: 45986603, name: "Snatch Steal", rule: "The owner of the monster gains the 1000 LP, in the own Standby Phase of that owner. In Tag, the Standby Phase of the own duelist turn counts, and the team LP gains." },
];

/**
 * Table formats where a live scenario proves the rule of one card (by passcode). Add a card here only when the outcome of a
 * scenario in tests/scenarios/multiplayer asserts the rule of THAT card at that table. A card whose script shares code with a
 * proven card stays "pending" until it has a scenario of its own. catalog.test.ts compares this with LIVE_PROOF in catalog.ts.
 */
export const CARD_RULE_PROOF: Readonly<Record<number, readonly MultiplayerFormat[]>> = {
  72892473: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  74519184: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  33396948: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  6165656: ["ffa3", "tag"], // owner 2026-11-22
  92182447: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  53334471: ["ffa3", "ffa4", "tag"], // receiving-field restrictions
  90846359: ["ffa3", "ffa4", "tag"], // receiving-field restrictions
  6357341: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  13532663: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  14057297: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  15305240: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  17178486: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  17484499: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  18326736: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  21208154: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  22804644: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  22888900: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  23746827: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  23846921: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  27204311: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  30426226: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  33508719: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  35059553: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  37313786: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  57728570: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  62966332: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  82301904: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  83555666: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  98139712: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  100200298: ["ffa3", "ffa4", "tag"], // owner 2026-10-18
  101402094: ["ffa3", "ffa4", "tag"], // owner 2026-10-18

  55063751: ["ffa3", "ffa4", "tag"], // Gameciel (Kaiju procedure)
  102380: ["ffa3", "ffa4", "tag"], // Lava Golem
  63014935: ["ffa3"], // Volcanic Queen
  10000080: ["ffa3"], // The Winged Dragon of Ra - Sphere Mode
  90669991: ["ffa3", "ffa4", "tag"], // Pineapple Blast
  15693423: ["ffa3", "ffa4", "tag"], // Evenly Matched
  100464005: ["ffa3", "tag"], // Finger Game (owner exception)
  29843091: ["ffa3", "ffa4", "tag"], // Ojama Trio
  71645242: ["ffa3", "tag"], // Black Garden
  80551022: ["ffa3"], // Mimighoul Slime
  83778600: ["ffa3", "ffa4", "tag"], // Foolish Revival
  76375976: ["ffa3", "ffa4", "tag"], // Mystic Mine
  57314798: ["ffa3"], // Number 100: Numeron Dragon
  38817295: ["ffa3"], // Ultimate Sky
  3549275: ["ffa3", "ffa4", "tag"], // Dice Jar
  72405967: ["ffa3", "ffa4", "tag"], // Royal Tribute
  44656491: ["ffa3", "ffa4", "tag"], // Messenger of Peace
  28674152: ["ffa3", "ffa4", "tag"], // Radian (Kaiju procedure)
  29726552: ["ffa3", "ffa4", "tag"], // Kumongous (Kaiju procedure)
  36956512: ["ffa3", "ffa4", "tag"], // Gadarla (Kaiju procedure)
  48770333: ["ffa3", "ffa4", "tag"], // Thunder King (Kaiju procedure)
  63941210: ["ffa3", "ffa4", "tag"], // Jizukiru (Kaiju procedure)
  93332803: ["ffa3", "ffa4", "tag"], // Dogoran (Kaiju procedure)
  25920413: ["ffa3", "ffa4", "tag"], // Alien Skull (Lava procedure)
  46565218: ["ffa3", "ffa4", "tag"], // Santa Claws (Lava procedure)
  33331231: ["ffa3", "ffa4", "tag"], // H.A.M.P. (Lava procedure, both fields)
  64203620: ["ffa3", "ffa4", "tag"], // Jormungardr (Nordic)
  91697229: ["ffa3", "ffa4", "tag"], // Fenrir (Nordic)
  75732622: ["ffa3", "ffa4", "tag"], // Grinder Golem
  82090807: ["ffa3", "ffa4", "tag"], // Fallen of Argyros
  11654067: ["ffa3", "ffa4", "tag"], // Fire Ejection
  14470845: ["ffa3", "ffa4", "tag"], // Ojama Duo
  28062325: ["ffa3", "ffa4", "tag"], // Bamboo Scrap
  42956963: ["ffa3", "ffa4", "tag"], // Nightmare Archfiends
  55465441: ["ffa3", "ffa4", "tag"], // Give and Take
  6203182: ["ffa3", "ffa4", "tag"], // Two Toads with One Sting
  17228908: ["ffa3", "ffa4", "tag"], // Lost World
  33970665: ["ffa3", "ffa4", "tag"], // Guts of Steel
  36890111: ["ffa3", "ffa4", "tag"], // Mansion of the Dreadful Dolls
  52782439: ["ffa3", "ffa4", "tag"], // Exceptional Schedule
  62767644: ["ffa3", "ffa4", "tag"], // Inferno of the Ashened
  72554664: ["ffa3", "ffa4", "tag"], // Light of the Branded
  73355951: ["ffa3", "ffa4", "tag"], // Alpha Summon
  76384284: ["ffa3", "ffa4", "tag"], // Trojan Gladiator Beast
  78610936: ["ffa3", "ffa4", "tag"], // Xyz Encore
  80044027: ["ffa3", "ffa4", "tag"], // Mikanko Fire Dance
  93775296: ["ffa3", "ffa4", "tag"], // Reverse Reuse
  93912845: ["ffa3", "ffa4", "tag"], // Revival Gift
  99330325: ["ffa3", "ffa4", "tag"], // Interrupted Kaiju Slumber
  1041278: ["ffa3", "ffa4", "tag"], // Branded Expulsion
  8837932: ["ffa3", "ffa4", "tag"], // Cubic Mandala
  13204145: ["ffa3", "ffa4", "tag"], // Mimighoul Maker
  13935001: ["ffa3", "ffa4", "tag"], // Lunalight Serenade Dance
  14283055: ["ffa3", "ffa4", "tag"], // Concours de Cuisine
  49966595: ["ffa3", "ffa4", "tag"], // Graydle Parasite
  63086455: ["ffa3", "ffa4", "tag"], // Terrors of the Overroot
  85698115: ["ffa3", "ffa4", "tag"], // Terrors of the Afterroot
  93983867: ["ffa3", "ffa4", "tag"], // Trick Box
  96857854: ["ffa3", "ffa4", "tag"], // Diamond Duston
  561300: ["ffa3", "ffa4", "tag"], // Poisonous Viper
  7392745: ["ffa3", "ffa4", "tag"], // Chewbone
  7623640: ["ffa3", "ffa4", "tag"], // Ceruli, Guru of Dark World
  11677278: ["ffa3", "ffa4", "tag"], // Mimighoul Armor
  22404675: ["ffa3", "ffa4", "tag"], // Mithra the Thunder Vassal
  22411609: ["ffa3", "ffa4", "tag"], // Volcanic Trooper
  23920796: ["ffa3", "ffa4", "tag"], // Mimighoul Cerberus
  25131968: ["ffa3", "ffa4", "tag"], // Ken the Warrior Dragon
  26964762: ["ffa3", "ffa4", "tag"], // Destiny HERO - Dark Angel
  30069398: ["ffa3", "ffa4", "tag"], // Wall of Ivy
  37129797: ["ffa3", "ffa4", "tag"], // Vampire Sucker
  38041940: ["ffa3", "ffa4", "tag"], // Seed of Flame
  39829561: ["ffa3", "ffa4", "tag"], // Destiny HERO - Departed
  41141943: ["ffa3", "ffa4", "tag"], // Superheavy Samurai Transporter
  43066927: ["ffa3", "ffa4", "tag"], // Mimighoul Fairy
  44689688: ["ffa3", "ffa4", "tag"], // Jurrac Spinos
  48228390: ["ffa3", "ffa4", "tag"], // Pyrite Knight
  50415441: ["ffa3", "ffa4", "tag"], // Mimighoul Archfiend
  52126602: ["ffa3", "ffa4", "tag"], // Gen the Diamond Tiger
  54191698: ["ffa3", "ffa4", "tag"], // Number 29: Mannequin Cat
  74440055: ["ffa3", "ffa4", "tag"], // Cactus Fighter
  81522098: ["ffa3", "ffa4", "tag"], // Mimighoul Dragon
  82933935: ["ffa3", "ffa4", "tag"], // Mimighoul Flower
  69811710: ["ffa3", "ffa4", "tag"], // Girsu, the Orcust Mekk-Knight
  82012319: ["ffa3", "ffa4", "tag"], // Scrap Golem
  9400127: ["ffa3", "ffa4", "tag"], // Flogos, the Wind Warrior
  78783557: ["ffa3", "ffa4", "tag"], // Veidos the Eruption Dragon of Extinction
  82773292: ["ffa3", "ffa4", "tag"], // Indulged Darklord
  88124568: ["ffa3", "ffa4", "tag"], // SPYRAL Double Agent
  71015787: ["ffa3", "ffa4", "tag"], // Silent Wobby
  68378605: ["ffa3", "ffa4", "tag"], // Vodnika the Water Dragon
  26913989: ["ffa3", "ffa4", "tag"], // Geistgrinder Golem
  82994509: ["ffa3", "ffa4", "tag"], // Horseytail
  81003500: ["ffa3", "ffa4", "tag"], // Necroid Shaman
  66661678: ["ffa3", "ffa4", "tag"], // Royal Knight of the Ice Barrier
  57844634: ["ffa3", "ffa4", "tag"], // Nimble Musasabi
  65676461: ["ffa3", "ffa4", "tag"], // Number 32: Shark Drake
  59900655: ["ffa3", "ffa4", "tag"], // Gold Pride - Nytro Head
  63013339: ["ffa3", "ffa4", "tag"], // Sky Striker Ace - Camellia
  65477143: ["ffa3", "ffa4", "tag"], // Abyss Actor - Liberty Dramatist
  40343749: ["ffa3", "ffa4", "tag"], // House Duston
  3685372: ["ffa3", "ffa4", "tag"], // CXyz Gimmick Puppet Fanatix Machinix
  47126872: ["ffa3", "ffa4", "tag"], // Space-Time Police
};

export const MULTIPLAYER_CARD_RULES: readonly MultiplayerCardRule[] = CARD_RULE_DRAFTS.map((draft) => {
  const proven = [...(CARD_RULE_PROOF[draft.code] ?? [])];
  return { ...draft, engine: proven.length > 0 ? "native" : "pending", proven };
});

const TABLE_FORMAT: Record<Exclude<MultiplayerTable, "1v1">, MultiplayerFormat> = {
  tag: "tag",
  ffa3: "ffa3",
  ffa4: "ffa4",
};

export const MULTIPLAYER_TABLE_LABEL: Record<Exclude<MultiplayerTable, "1v1">, string> = {
  tag: "2v2 Tag Duel",
  ffa3: "3-player free-for-all",
  ffa4: "4-player free-for-all",
};

const BY_CODE = new Map<number, MultiplayerForbidden>(MULTIPLAYER_FORBIDDEN.map((entry) => [entry.code, entry]));

/**
 * Find the forbidden entry for a card at a table. `alias` is the `alias` column of cards.cdb:
 * an alternate art has alias = passcode of the original card, so it matches the same entry.
 * Returns undefined for the "1v1" table.
 */
export function multiplayerForbiddenFor(
  table: MultiplayerTable,
  code: number,
  alias = 0,
): MultiplayerForbidden | undefined {
  if (table === "1v1") return undefined;
  const format = TABLE_FORMAT[table];
  const entry = BY_CODE.get(code) ?? (alias ? BY_CODE.get(alias) : undefined);
  return entry && entry.formats.includes(format) ? entry : undefined;
}
