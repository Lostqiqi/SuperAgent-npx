/**
 * 后台任务存储（对齐 Python 版 TASK_STORE 字典）
 */
const TASK_STORE = new Map();

export function setTask(taskId, value) {
  TASK_STORE.set(taskId, value);
}

export function getTask(taskId) {
  return TASK_STORE.get(taskId) ?? { status: 'not_found' };
}

export function taskCount() {
  return TASK_STORE.size;
}