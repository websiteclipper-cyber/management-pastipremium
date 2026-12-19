export const maxIncentiveAmount = 1_000_000;

export function bonusVideoIds(videos) {
  const countByShift = new Map();
  const bonusIds = new Set();
  const ordered = [...videos].sort((a, b) => a.submitted_at - b.submitted_at || a.id - b.id);
  for (const video of ordered) {
    const approved = countByShift.get(video.shift_id) ?? video.approved_in_shift;
    if (approved >= video.target) bonusIds.add(video.id);
    countByShift.set(video.shift_id, approved + 1);
  }
  return bonusIds;
}
