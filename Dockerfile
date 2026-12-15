FROM odoo:18.0

USER root

RUN apt-get update && apt-get install -y --no-install-recommends \
    libpango-1.0-0 \
    libpangoft2-1.0-0 \
    libreoffice \
    curl \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /tmp/requirements.txt
RUN python3 -c "import venv; venv.create('/opt/odoo-venv', system_site_packages=True, with_pip=False)" \
    && echo "import sys; sys.path.insert(0, '/opt/odoo-venv/lib/python3.12/site-packages')" > /usr/local/lib/python3.12/dist-packages/odoo_venv.pth \
    && pip3 --python /opt/odoo-venv/bin/python install --no-cache-dir --disable-pip-version-check -r /tmp/requirements.txt \
    && rm -f /tmp/requirements.txt

USER odoo
