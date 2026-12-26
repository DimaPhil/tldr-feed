"""Summarize structure without printing private source content or URLs."""
import json
import sys
from pathlib import Path


def inspect(data):
    if 'status' in data and data['status'] not in ('completed', 'done'):
        raise ValueError('unfinished result')
    result = data.get('result') or data
    article = result['article']
    sections = article['sections']
    if not sections:
        raise ValueError('empty article')
    duration = result.get('durationMs') or (result.get('transcript') or {}).get('durationMs')
    frames = {f['id'] for f in result.get('frames', [])}
    used = set()
    warnings = []
    spans = []
    for i, section in enumerate(sections):
        start = section['atMs']
        end = sections[i + 1]['atMs'] if i + 1 < len(sections) else duration
        if start < 0 or (end is not None and end <= start):
            warnings.append([i + 1, 'check timestamp order'])
        if end is not None:
            spans.append([end - start, i + 1])
        figure = section.get('figure')
        if not figure:
            continue
        key = figure['frameId']
        if key in used or ('frames' in result and key not in frames):
            warnings.append([i + 1, 'duplicate or missing frame'])
        if figure['atMs'] < start or (end is not None and figure['atMs'] >= end):
            warnings.append([i + 1, 'frame outside section'])
        used.add(key)
    return dict(writer=result.get('model') or (result.get('transcript') or {}).get('writerModel'),
                sections=len(sections), uniqueFrames=len(used), firstMs=sections[0]['atMs'],
                longestMsAndSection=sorted(spans, reverse=True)[:3], warnings=warnings)


if __name__ == '__main__':
    if not sys.argv[1:]:
        sys.exit('Usage: python3 article_check.py ARTICLE.json [...]')
    for path in sys.argv[1:]:
        print(Path(path).name, json.dumps(inspect(json.loads(Path(path).read_text()))))
