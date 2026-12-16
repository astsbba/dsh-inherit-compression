/**
 * 去掉标题开头的旧插件前缀。
 *
 * 只认旧版本真实写过的会话编号，以及带插件名的前缀。
 * 普通的 [项目笔记] / [IMPORTANT] 不属于我们，绝不在启动时替用户删标题。
 * 纯函数单独放一份，测试不必加载整个宿主入口和官方包。
 */
export function stripTitlePrefix(title) {
  const text = String(title ?? '')
  const stripped = text.replace(/^(?:\[(?:[0-9a-f]{4,16}|retrace|message-editor)\]|【(?:[0-9a-f]{4,16}|retrace|message-editor)】)\s*/i, '')
  return stripped === text ? text : stripped
}
