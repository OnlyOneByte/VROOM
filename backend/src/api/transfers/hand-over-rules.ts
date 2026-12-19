export interface HandOverRules {
  photosNotCopied: 'delete' | 'keep';
  copiedOriginals: 'delete' | 'keep';
  pendingInvites: 'cancel' | 'move';
}

export function handOverRules(): HandOverRules {
  return { photosNotCopied: 'keep', copiedOriginals: 'keep', pendingInvites: 'move' };
}
