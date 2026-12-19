export interface HandOverRules {
  photosNotCopied: 'delete' | 'keep';
  pendingInvites: 'cancel' | 'move';
}

export function handOverRules(): HandOverRules {
  return { photosNotCopied: 'keep', pendingInvites: 'move' };
}
