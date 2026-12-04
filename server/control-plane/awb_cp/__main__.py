from awb_common.cli import run

from .app import create_control_plane_app

if __name__ == "__main__":
    run(create_control_plane_app, role="control-plane")
