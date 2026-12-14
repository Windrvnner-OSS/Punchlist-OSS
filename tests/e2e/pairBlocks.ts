/**
 * The items one claim holds in the two-PC cases (`pair` in splitKit.ts). Blocks go to a PC by a hash of the PCs'
 * ids, so a case that needs both PCs to work needs enough blocks that neither is left with none: with the 20 items a
 * block holds by default, 100 items are 5 blocks and one PC in 16 pairs got none. Five items make 20 blocks.
 */
export const PAIR_BLOCK = 5;
