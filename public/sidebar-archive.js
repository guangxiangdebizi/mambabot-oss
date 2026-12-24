// Archived projects: put away, not deleted. They and their pinned chats leave the sidebar and the
// lists a project is chosen from; 侧栏 ⋯ › 已归档 lists them and brings them back. Files, chats and
// scheduled tasks stay as they are, and search still finds the chats.

export const activeProjects = (projects) => (projects || []).filter((p) => !p.archived);
export const archivedProjects = (projects) => (projects || []).filter((p) => p.archived);

/** Chats to list outside their project: those of an archived project stay with it. */
export function outsideArchive(chats, projects) {
  const away = new Set(archivedProjects(projects).map((p) => p.id));
  return away.size ? chats.filter((c) => !away.has(c.projectId)) : chats;
}
