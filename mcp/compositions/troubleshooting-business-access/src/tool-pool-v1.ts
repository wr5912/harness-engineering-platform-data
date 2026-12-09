// V1 单一工具池；由本组合源码导入，随 LFX 执行包冻结。没有设备 ID、权限授予或自动执行指令。
export const toolPoolV1 = {
  version: 'v1', phase: 'A-readonly',
  selection: '先核观察位置、对象绑定和时间；同等适用 SOC 优先。未满足资格或待独立验收的入口不执行。',
  checks: {
    pathEvidence: {
      title: '故障时流量与实际阻断',
      providers: [
        { source: 'SOC', alias: 'graph', serverId: 'ai-soc-graph', method: 'GET', path: '/graph/path/evidence', operation: 'get_graph_path_evidence',
          phaseA: true, priority: 85, placement: '网络设备观察点', time: 'explicit-window',
          binding: '原源/目的IP、协议、目的端口、明确查询窗；返回观察者与索引+事件ID，不把候选设备作为实经路径',
          permission: '现有 SOC 路径数据只读权限', transform: 'projectPathTraffic' },
        { source: 'SOC', alias: 'event', serverId: 'ai-soc-event', method: 'GET', path: '/event/{id}', operation: 'get_event_by_id',
          phaseA: true, priority: 85, placement: '同一已有网络设备事件', time: 'same-event', maxReads: 1,
          binding: '只回读已匹配的 index+id，核实观察者、事件时间、连接与动作；不按 ID 搜全索引',
          permission: '现有 SOC 原始事件与索引只读权限，拒绝不换权限', transform: 'mergePathEventDetail' },
        { source: 'SOC', alias: 'graph', serverId: 'ai-soc-graph', method: 'GET', operation: 'get_reachability_policy_flow_evidence',
          phaseA: true, priority: 65, placement: '网络设备日志汇总', time: 'soc-window-only',
          binding: '原源/目的IP、协议、目的端口；SOC自身查询窗，不替代故障历史窗',
          permission: '现有 SOC 策略流量只读权限', transform: 'flowFacts' },
      ],
    },
    devicePolicy: {
      title: '设备安全策略配置和匹配记录',
      alias: 'ingest', serverId: 'ai-soc-ingest', operation: 'get_admin_entity_data_path_policies',
    },
    targetConnection: {
      title: '目标进程的入站 TCP 观察',
      providers: [
        { source: 'SOC', alias: 'event', serverId: 'ai-soc-event', method: 'POST', path: '/event/evidence/search', operation: 'search_event_evidence',
          phaseA: true, priority: 69, placement: '唯一目标本机的 Sysmon 网络事件', time: 'explicit-window', maxReads: 1, size: 8,
          binding: '固定目标观察地址、原源/目的地址、TCP、目的端口及已知源端口；响应二次核对入站方向和来源绑定',
          permission: '现有 SOC 事件证据读取；POST 只查既有事件，不对模型开放、不走通用搜索、拒绝不换权限', transform: 'targetConnectionPage' },
      ],
      identity: {
        alias: 'master', serverId: 'ai-soc-master', method: 'GET',
        sources: 'get_soc_asset_source_records', resolve: 'get_soc_asset_source_identities_resolve',
      },
    },
    sourceTcp: {
      title: '原客户端 TCP 建连',
      providers: [
        { source: 'SOC', serverId: 'ai-soc-response', actionKey: 'diagnose-source-tcp', phaseA: false, priority: 100,
          discovery: { alias: 'response', definitions: 'get_resp_action_defs', candidates: 'get_resp_actions_target_candidates' },
          qualification: '按资格、待独立验收', placement: '原客户端', time: 'execution-time-only',
          binding: '动作定义、当前候选与原客户端一致，不代换其他设备', permission: '沿独立动作合同核授权、资格与执行回执', transform: '只接受绑定原连接的同次 TCP 结果；设备会话失败不是 TCP 失败' },
        { source: 'Skill', skill: null, phaseA: false, priority: 90, qualification: '轻量源端 TCP Skill 待独立验收，尚无已核入口',
          placement: '原客户端', time: 'execution-time-only', binding: '原客户端及原连接', permission: '独立验收及设备授权', transform: '同次源端连接结果或未知，不替代历史故障证据' },
      ],
    },
    instanceComparison: {
      title: '实例侧单点对照',
      providers: [
        { source: 'Skill', placement: '实例运行时', time: 'execution-time-only', phaseA: false,
          entrypoint: { tool: 'collect_secops_access_evidence', receipt: 'field_checks' },
          modes: ['源、目的各一次 ICMP（ping 或实例本机数据报）', '目标单端口 TCP'],
          binding: '在同一实例以原 Run 的已确认源、目的及目标端口执行；没有 SOC 台账命中仍可按已核地址验证',
          transform: '分别保存 SOC 原查询、两端 ICMP 及目标 TCP 结果，结论限定实例观察点' },
      ],
    },
    deviceComparison: {
      title: '指定旁路设备单端口对照',
      providers: [
        { source: 'SOC', serverId: 'ai-soc-response', actionKey: 'diagnose-source-tcp', phaseA: false,
          placement: '用户明确指定并与 SOC 合格候选唯一匹配的旁路设备', time: 'execution-time-only',
          binding: '独立候选资格，本会话原 Run 的同一目的、协议和服务端口',
          transform: '区分原端和旁路回执。缺同次实际观测时保留各自测试边界' },
      ],
    },
    portEvidence: {
      title: '目标指定端口监听',
      providers: [
        { source: 'SOC', alias: 'master', serverId: 'ai-soc-master', method: 'GET', operation: 'get_soc_asset_port_evidence',
          phaseA: true, priority: 70, placement: '目标设备的已有监听记录', time: 'soc-latest',
          binding: '唯一目标及原协议、目的端口', permission: '现有 SOC 端口记录只读权限', transform: 'portFacts；NO_RECORD=待核，不是未监听' },
        { source: 'Skill', skill: 'fault-analysis', phaseA: false, priority: 60,
          entrypoint: { tool: 'collect_secops_access_evidence', receipt: 'field_checks', check: 'target-listener' },
          placement: '实际目标的本机网络命名空间', time: 'execution-time-only',
          binding: '实例内目标 IPv4 与本机地址完全匹配后，才查询该单 TCP 端口的监听；异机需已授权的目标采集绑定',
          permission: '本机只读采集', transform: '保留监听地址、位置和时间；不把实例建连结果当作目标监听' },
      ],
    },
  },
} as const

export const [pathTrafficRead, pathEventRead, policyFlowRead] = toolPoolV1.checks.pathEvidence.providers
export const devicePolicyRead = toolPoolV1.checks.devicePolicy
export const [targetPortRead, localTargetListener] = toolPoolV1.checks.portEvidence.providers
export const [targetConnectionRead] = toolPoolV1.checks.targetConnection.providers
export const targetConnectionIdentity = toolPoolV1.checks.targetConnection.identity
export const [sourceTcpAction] = toolPoolV1.checks.sourceTcp.providers

export function eligiblePathTraffic(input: { from?: string; to?: string }) {
  return pathTrafficRead.phaseA && pathTrafficRead.time === 'explicit-window' && Boolean(input.from && input.to)
}
