"""phoenix-tools: the MCP tools server (LLD §6.3). Stateless, read-only tools, called by workers
only inside step(), so a saved result is never asked for again. PHX-055: calculate. More tools
(analyze_table, describe_stats) join in later tickets."""

import ast
import asyncio
import operator
import os

from mcp.server.fastmcp import FastMCP

MAX_LEN = 200  # an LLM-written expression; long input is a mistake or an attack
MAX_EXPONENT = 100  # 9**9**9 would hang the server (and every task waiting on it)
BINARY = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow,
}
UNARY = {ast.UAdd: operator.pos, ast.USub: operator.neg}


def calculate(expression: str) -> float | int:
    """Evaluate arithmetic: numbers, + - * / // % ** and brackets. Never eval(): the expression
    comes from an LLM-written plan, so names, calls and attributes are refused."""
    if len(expression) > MAX_LEN:
        raise ValueError(f"expression longer than {MAX_LEN} characters")

    def walk(node: ast.AST) -> float | int:
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            return node.value
        if isinstance(node, ast.UnaryOp) and type(node.op) in UNARY:
            return UNARY[type(node.op)](walk(node.operand))
        if isinstance(node, ast.BinOp) and type(node.op) in BINARY:
            left, right = walk(node.left), walk(node.right)
            if isinstance(node.op, ast.Pow) and abs(right) > MAX_EXPONENT:
                raise ValueError(f"exponent {right} is larger than {MAX_EXPONENT}")
            return BINARY[type(node.op)](left, right)
        raise ValueError(f"not allowed in a calculation: {ast.dump(node)[:60]}")

    try:
        return walk(ast.parse(expression, mode="eval").body)
    except SyntaxError as err:
        raise ValueError(f"not an expression: {expression!r}") from err
    except ZeroDivisionError as err:
        raise ValueError("division by zero") from err


mcp = FastMCP("phoenix-tools", host="0.0.0.0", port=int(os.environ.get("PORT", "8100")), stateless_http=True, json_response=True)
DELAY_S = int(os.environ.get("TOOLS_DELAY_MS", "0")) / 1000  # chaos tests only: so a kill lands mid-call


@mcp.tool(name="calculate", description=calculate.__doc__)
async def calculate_tool(expression: str) -> float | int:
    # One line per call: the server keeps no state, but `docker logs` survives a kill, so Chaos 7b counts these.
    print(f"call calculate {expression!r}", flush=True)
    await asyncio.sleep(DELAY_S)
    return calculate(expression)

if __name__ == "__main__":
    mcp.run(transport="streamable-http")
