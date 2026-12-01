# phoenix-tools: the Python MCP server (LLD §6.3), its own image.
FROM python:3.12.11-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py ./
USER nobody
EXPOSE 8100
CMD ["python", "server.py"]
