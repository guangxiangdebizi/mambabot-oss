// The menu of a project in the sidebar and what its items do. The sidebar passes in the page's
// state and helpers.
export function createProjectMenu({
  state, api, toast, hooks, foldStore, findProject, currentProject, refreshList, renderList, saveOpenProjects,
}) {
  const failed = (err) => { if (err.status !== 401) toast(err.message); };

  function rename(p) {
    hooks.askName('重命名项目', p.name, 60, async (name) => {
      await api(`/api/projects/${p.id}`, { method: 'PATCH', body: { name } });
      await refreshList();
    });
  }

  /** The project leaves the sidebar: fold it, and do not start the next chat in it. */
  function leave(p) {
    state.openProjects.delete(p.id);
    saveOpenProjects();
    if (state.draftProject === p.id) state.draftProject = null;
  }

  async function remove(p) {
    const n = p.conversations;
    if (!(await hooks.confirmDialog('删除项目？', `将删除项目“${p.name}”。${n ? `其中 ${n} 个对话会移到项目之外，仍在原目录中运行。` : ''}${p.members ? `${p.members} 位成员会失去访问，共享的任务和动态会一起删掉。` : ''}服务器上的目录 ${p.dir} 和里面的文件不会被删除。`))) return;
    try {
      await api(`/api/projects/${p.id}`, { method: 'DELETE' });
      leave(p);
      foldStore?.prune(p.id);
      if (state.conv?.projectId === p.id) state.conv.projectId = null;
      await refreshList();
      hooks.render();
      toast('已删除项目');
    } catch (err) { failed(err); }
  }

  /** Pinned projects stay at the top of the list. */
  async function setPinned(p, pinned) {
    try {
      const res = await api(`/api/projects/${p.id}`, { method: 'PATCH', body: { pinned } });
      state.projects = res.projects;
      renderList();
      toast(pinned ? '已置顶' : '已取消置顶');
    } catch (err) { failed(err); }
  }

  async function setArchived(p, archived) {
    const n = p.activeTasks || 0;
    if (archived && n && !(await hooks.confirmDialog('归档项目？', `“${p.name}”还有 ${n} 个定时任务开着。归档只是从侧栏收起，它们仍会按时运行；不需要的话请先到「工作空间定时任务」里关掉。`, '仍然归档', false))) return;
    try {
      await api(`/api/projects/${p.id}`, { method: 'PATCH', body: { archived } });
      leave(p);
      await refreshList();
      hooks.render();
      if (archived) toast('已归档，在侧栏「⋯ › 已归档」里能找回', { actionLabel: '撤销', onAction: () => setArchived(p, false) });
      else toast('已取消归档');
    } catch (err) { failed(err); }
  }

  return function openProjectMenu(anchor, id) {
    const p = findProject(id);
    if (!p) return;
    const tasks = { icon: 'clock', label: '工作空间定时任务', run: () => { hooks.closeDrawer(); hooks.openTasks({ projectId: id }); } };
    const name = { icon: 'pencil', label: '重命名', run: () => rename(p) };
    const del = { icon: 'trash', label: '删除项目', danger: true, run: () => remove(p) };
    hooks.openMenu(anchor, p.archived ? [
      { icon: 'undo', label: '取消归档', run: () => setArchived(p, false) },
      tasks, name, del,
    ] : [
      { icon: 'compose', label: '新对话', run: () => hooks.newChat(id) },
      tasks,
      { icon: 'folder', label: '浏览文件', run: () => { if (currentProject()?.id !== id) hooks.newChat(id); hooks.openFiles(); } },
      { icon: 'users', label: p.members ? `共享项目（${p.members} 位成员）` : '共享项目', run: () => { hooks.closeDrawer(); hooks.openTeam(id); } },
      { icon: 'sliders', label: '项目设置与指令', run: () => hooks.openProjectSettings?.(id) },
      { icon: 'git-branch', label: 'Git 变更与提交', run: () => hooks.openGitPanel?.({ key: id, tab: 'git' }) },
      { icon: 'pin', label: p.pinned ? '取消置顶' : '置顶', run: () => setPinned(p, !p.pinned) },
      name,
      { icon: 'archive', label: '归档项目', run: () => setArchived(p, true) },
      del,
    ]);
  };
}
