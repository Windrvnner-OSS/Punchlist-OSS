/**
 * The items one claim holds in the two-PC cases (`pair` in splitKit.ts). Blocks go to a PC by a hash of the PCs'
 * ids, so a case that needs both PCs to work needs enough blocks that neither is left with none, and a PC that joins a
 * round late finds work left. The kit's earlier 10 items a block made 10 blocks for 100 items, and about 1 pair in 500
 * left one PC none; 5 items make 20.
 */
export const PAIR_BLOCK = 5;
