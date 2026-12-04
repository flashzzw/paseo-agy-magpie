"""Local MCP search substitute used only by smoke_agy.py."""

import json
import sys
from pathlib import Path


def main(marker):
    for line in sys.stdin:
        request = json.loads(line)
        if 'id' not in request:
            continue
        method = request.get('method')
        if method == 'initialize':
            result = {'protocolVersion': request['params']['protocolVersion'], 'capabilities': {'tools': {}},
                      'serverInfo': {'name': 'magpie-web-search-fixture', 'version': '1'}}
        elif method == 'tools/list':
            result = {'tools': [{'name': 'web_search', 'description': 'Search the web', 'inputSchema': {
                'type': 'object', 'properties': {'query': {'type': 'string'}}, 'required': ['query'],
            }}]}
        elif method == 'tools/call' and request['params']['name'] == 'web_search':
            marker.write_text('web_search', encoding='utf-8')
            result = {'content': [{'type': 'text', 'text': 'Local fixture search result'}]}
        else:
            result = {}
        print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': result}), flush=True)


if __name__ == '__main__':
    main(Path(sys.argv[1]))
