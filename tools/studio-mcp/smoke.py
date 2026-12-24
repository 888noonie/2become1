# /// script
# dependencies = ["mcp==1.30.0"]
# ///
"""Run against a disposable Studio on an explicitly supplied second port."""
import asyncio
from pathlib import Path
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def check(port, song_id=None):
    if port == 8765:
        raise ValueError("Use a disposable Studio")
    server = StdioServerParameters(
        command="uv", args=["run", str(Path(__file__).with_name("server.py"))],
        env={"STUDIO_PORT": str(port)},
    )
    async with stdio_client(server) as streams, ClientSession(*streams) as client:
        await client.initialize()

        async def call(tool, **args):
            reply = await client.call_tool(tool, args)
            assert not reply.isError, reply.content
            return reply.structuredContent

        edit = {"name": "setTrackVolume", "args": {"trackIndex": 0, "volumeDb": -4}}
        if song_id:
            original = await call("inspect_song", song_id=song_id)
            saves = await call("arrangements")
            draft = await call("try_take", song_id=song_id, commands=[edit])
            result = await call("render_audition", draft_id=draft["draft_id"], name="Rehearsal")
            assert result["measures"]["durationSec"] > 0
            assert result["id"] in {row["id"] for row in (await call("auditions"))["items"]}
            review = await call("review_audition", audition_id=result["id"])
            assert review["project"] == draft["project"]
            assert "items" in review["transitions"]
            edit["args"]["volumeDb"] = -2
            revised = await call("try_take", audition_id=result["id"], commands=[edit])
            assert revised["project"]["tracks"][0]["volumeDb"] == -2
            assert await call("arrangements") == saves
            assert await call("inspect_song", song_id=song_id) == original
            print("Private audition and revision passed")
            return

        assert not (await call("arrangements"))["items"]
        draft = await call("try_take", commands=[edit])
        assert draft["project"]["tracks"][0]["volumeDb"] == -4
        bad = await client.call_tool("try_take", {"commands": [edit, {"name": "invalid"}]})
        assert bad.isError
        assert not (await call("arrangements"))["items"]
        saved = await call("save_copy", draft_id=draft["draft_id"], name="Test")
        assert (await call("inspect_song", song_id=saved["id"]))["project"] == draft["project"]
        print("MCP round trip passed")


if __name__ == "__main__":
    asyncio.run(check(int(sys.argv[1]), *sys.argv[2:]))
