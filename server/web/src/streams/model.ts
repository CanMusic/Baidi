import type { Stream } from '../api'

/** 按节点和关键词筛选视频源。 */
export function visibleStreams(items: Stream[], search: string, nodes?: string[]) {
  const query = search.trim().toLowerCase()
  return items.filter(/** 同时应用节点和关键词筛选。 */ item => (!nodes || nodes.includes(item.nodeId))
    && (!query || [item.name, item.id, item.nodeName].some(text => text.toLowerCase().includes(query))))
}

/** 判断在线或重连中的视频源是否允许播放。 */
export function canPlay(item: Stream) {
  return item.available && (item.connected || item.reconnecting && item.streaming)
}
