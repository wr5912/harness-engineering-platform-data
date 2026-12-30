"""仅限七个只读组合的 LFX 节点。网络断连只补送一次，不能重跑已受理的检查。"""
from uuid import uuid4

import httpx
from hep_lfx import current_run
from lfx.schema import Data


DISCONNECTED = (httpx.ReadError, httpx.WriteError, httpx.RemoteProtocolError, httpx.ConnectError)


class DeliveryLost(RuntimeError):
    """两次回传都断开，未能核实本次回执。"""


async def child(build, name):
    """独立子检查不可用时，父组合仍汇总其他检查。不吞掉版本、权限或范围错误。"""
    try:
        return await build()
    except Exception as error:
        cause = error
        while isinstance(cause, ValueError) and cause.__cause__:
            cause = cause.__cause__
        if not isinstance(cause, DeliveryLost):
            raise
        return Data(data={"kind": name, "status": "failed", "complete": False, "items": [],
                          "error": "检查结果回传中断，未取得该项完整结果。"})


class Delivery:
    def __init__(self, client):
        self.client = client

    async def post(self, url, *, json, **options):
        action = json.get("action")
        if action == "component":
            # 每次原生调用独立编号。同一节点在下一轮可再次执行。
            json = {**json, "name": "deliver", "input": {
                "deliveryId": uuid4().hex, "method": json["name"], "value": json["input"]}}
        elif action != "progress":
            return await self.client.post(url, json=json, **options)
        try:
            return await self.client.post(url, json=json, **options)
        except DISCONNECTED:
            # 原样发送同一编号。HTTP 拒绝、业务错误、超时和取消沿原路径处理。
            try:
                return await self.client.post(url, json=json, **options)
            except DISCONNECTED as error:
                raise DeliveryLost("检查结果回传中断") from error


async def run(build):
    # 保留原生批次并发、取消、子流程缓存与进度持久化。不可修改进程级回调。
    scope = current_run.get()
    if isinstance(scope["client"], Delivery):
        return await build()
    token = current_run.set({**scope, "client": Delivery(scope["client"])})
    try:
        return await build()
    finally:
        current_run.reset(token)
