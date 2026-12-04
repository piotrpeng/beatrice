from awb_common.cli import run

from .app import create_execution_node_app

if __name__ == "__main__":
    run(create_execution_node_app, role="execution-node")
