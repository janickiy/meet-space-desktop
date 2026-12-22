"""Generate plans with the actual signed runner, without a VPS, writes or networking."""
import contextlib
import importlib.util
import json
import pathlib
import sys
import types

if sys.platform == 'win32':
    sys.modules['fcntl'] = types.ModuleType('fcntl')
directory = pathlib.Path(__file__).resolve().parents[1] / 'resources/server-installer/web-v1'
spec = importlib.util.spec_from_file_location('desktop_web_installer', directory / 'runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
recipe = json.loads((directory / 'release.json').read_bytes())
options = dict(domain='meet.example.com', publicIpv4='8.8.8.8', allowSharedNginx=True, allowAlternateHttps=True)
facts = dict(os='ubuntu', osVersion='24.04', arch='arm64', cpus=4, memoryKiB=8 * 1024**2)
lock = dict(repository=runner.REPOSITORY, channel='default-branch', ref='main',
            **{k: recipe[k] for k in ('version', 'commit', 'sourceUrl', 'sourceSha256', 'sourceFiles', 'builtAt')})


def forbidden(*args, **kwargs):
    raise AssertionError('No remote changes permitted')


class HostPath(pathlib.PurePosixPath):
    """The target always runs Ubuntu, even when tests run on Windows."""
    def exists(self):
        return str(self) == '/var/run/docker.sock'


def prebuilt(manifest, arch, requested):
    assert requested == 'latest'
    version = '0.6.2-prebuilt.1'
    source = dict(lock, channel='prebuilt', ref=version, version=version)
    repository = manifest['prebuiltRepository']
    image = dict(repository=repository, version=version, commit=source['commit'], platform='linux/' + arch,
                 url=f'https://github.com/{repository}/releases/download/{version}/meetspace-{version}-linux-{arch}.tar.gz',
                 sha256='d' * 64, sizeBytes=12345678, indexSha256='e' * 64)
    return source, image


def host(ports, docker=b'', domain='other.example.com', images=False):
    def command(args, **kwargs):
        if args == ['ss', '-H', '-ltnp']:
            return ''.join(f'LISTEN 0 128 [::]:{port} [::]:* users:(("{service}",pid=412,fd=8))\n'
                           for port, service in ports.items()).encode()
        if args == ['ss', '-H', '-lnu'] or args == ['systemctl', 'is-active', '--quiet', 'nginx']:
            return b''
        if args == ['docker', 'ps', '--format', '{{.Names}} {{.Ports}}']:
            return docker
        if args == ['nginx', '-T']:
            return ('# configuration file /etc/nginx/nginx.conf:\nhttp { include /etc/nginx/sites-enabled/*; }\n'
                    '# configuration file /etc/nginx/sites-enabled/old.conf:\n'
                    'server { listen 443 ssl; server_name ' + domain + '; }\n').encode()
        raise AssertionError(args)
    runner.run = command
    try:
        settings = dict(options, imageMode='images', imageRelease='latest') if images else options
        plan = runner.plan_latest(settings, recipe)
    except runner.InstallError as exc:
        return exc.code
    runner.manifest_for_plan(recipe, plan)
    worker = runner.Worker.__new__(runner.Worker)
    worker.plan, worker.options = plan, plan['options']
    return dict(plan=plan, origin=worker.public_origin)


runner.initialize_layout = runner.write_atomic = runner.start_unit = forbidden
runner.lock_file = lambda *a: contextlib.nullcontext()
runner.platform_facts = lambda: facts
runner.docker_facts = lambda **kwargs: dict(installed=False)
runner.managed_marker = lambda: None
runner.disk_free = lambda: 60 * 1024**3
runner.dns_check = lambda opts: [opts['publicIpv4']]
runner.resolve_source = lambda manifest: lock
runner.resolve_prebuilt = prebuilt
runner.shutil.which = lambda name: '/usr/bin/' + name
runner.no_symlink = lambda *a: None
runner.pathlib = types.SimpleNamespace(Path=HostPath)
runner.NGINX_SITE_DIRECTORY = HostPath('/etc/nginx/sites-enabled')
runner.ROOT = HostPath('/opt/meetspace')
nginx = {80: 'nginx', 443: 'nginx', 19080: 'local'}
if __name__ == '__main__':
    cases = {
        'direct': host({}),
        'nginx': host(nginx),
        'nginxImages': host(nginx, images=True),
        'alternateImages': host({443: 'caddy'}, images=True),
        'occupiedDomain': host(nginx, domain=options['domain']),
        'docker': host({8443: 'app'}, b'edge 0.0.0.0:443->443/tcp\n'),
        'httpOnly': host({80: 'nginx', 443: 'caddy'}),
        'external': host({80: 'apache2', 443: 'haproxy'}),
        'external80': host({80: 'apache2'}),
        'full': host({443: 'caddy', **{p: 'app' for p in range(8443, 8543)}}),
    }
    # Replacing the listeners after confirmation must force a fresh plan.
    plan = cases['docker']['plan']
    host({8443: 'app', 8444: 'new-app'}, b'edge 0.0.0.0:443->443/tcp\n')
    try:
        runner.apply(dict(plan=plan, confirmedPlanHash=plan['hash'], jobId='e0b0d6f0-14f6-4c58-a674-9c9665465a62',
                          acceptAcmeTerms=True, confirmDockerInstall=True), recipe, {})
    except runner.InstallError as exc:
        cases['changed'] = exc.code
    print(json.dumps(cases))
